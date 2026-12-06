package mb_test

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"os"
	"strings"
	"testing"

	"moodboard/server/mb"
)

// A GIF with a comment extension (the place a GIF keeps text) holding a sentinel.
func gifWithComment(t *testing.T) []byte {
	t.Helper()
	img := image.NewPaletted(image.Rect(0, 0, 40, 20), []color.Color{color.RGBA{255, 0, 0, 255}, color.RGBA{0, 0, 255, 255}})
	var buf bytes.Buffer
	if err := gif.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	b := buf.Bytes()
	payload := "SECRET-GPS-LAT-37.97"
	comment := append([]byte{0x21, 0xFE, byte(len(payload))}, payload...)
	comment = append(comment, 0x00)
	// Before the trailer (0x3B): decoders read the comment and skip it.
	return append(append(append([]byte{}, b[:len(b)-1]...), comment...), 0x3B)
}

// An animated WebP's first bytes: a VP8X chunk with the animation flag. The resolver decides on these.
func animatedWebPHead() []byte {
	vp8x := []byte("VP8X")
	vp8x = binary.LittleEndian.AppendUint32(vp8x, 10)
	vp8x = append(vp8x, 0x02, 0, 0, 0, 39, 0, 0, 19, 0, 0) // flags: animation; canvas 40x20
	anim := []byte("ANIM")
	anim = binary.LittleEndian.AppendUint32(anim, 6)
	anim = append(anim, 0, 0, 0, 0, 0, 0)
	body := append(append([]byte("WEBP"), vp8x...), anim...)
	out := []byte("RIFF")
	out = binary.LittleEndian.AppendUint32(out, uint32(len(body)))
	return append(out, body...)
}

func resolve(t *testing.T, f *shareFixture, id string) (key, thumb, ver string) {
	t.Helper()
	w := f.e.rawWith("GET", "/api/mb/public/"+f.projA+"/files/"+id+"/src", map[string]string{"X-MB-Resolve": "s3cret"})
	if w.Code != 200 {
		t.Fatalf("resolve %s: %d %s", id, w.Code, w.Body.String())
	}
	var got struct{ Key, Thumb, Ver string }
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got.Key, got.Thumb, got.Ver
}

// Cloudflare delivers an animation over 50 megapixels without any transformation, and it does not
// clean AVIF or GIF metadata the way this server does: the Worker must never get the bucket key of an
// original that is not a still JPEG, PNG or WebP. It then asks this server, which sends a clean copy.
func TestResolverHandsOutOnlyStillJPEGPNGOrWebPOriginals(t *testing.T) {
	avif, err := os.ReadFile("testdata/halves.avif")
	if err != nil {
		t.Fatal(err)
	}
	f := newShareFixture(t)
	f.set(t, map[string]any{"public": true})
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	fields := map[string]string{"user_id": alice.Id, "project_id": f.projA}
	ids := map[string]string{
		"gif":           f.e.uploadFile(f.aTok, fields, "a.gif", "image/gif", gifWithComment(t)),
		"avif":          f.e.uploadFile(f.aTok, fields, "a.avif", "image/avif", avif),
		"animated webp": f.e.uploadFile(f.aTok, fields, "a.webp", "image/webp", animatedWebPHead()),
	}
	mb.WaitThumbs()
	mb.EnableResolver("s3cret")
	t.Cleanup(func() { mb.EnableResolver("") })
	for kind, id := range ids {
		if key, thumb, ver := resolve(t, f, id); key != "" || thumb != "" || ver == "" {
			t.Fatalf("%s: key %q thumb %q ver %q, want no key and a version", kind, key, thumb, ver)
		}
	}
	// A still PNG keeps the fast path.
	if key, _, _ := resolve(t, f, f.insA); !strings.HasPrefix(key, "mbinspirations/"+f.insA+"/") {
		t.Fatalf("png: key %q", key)
	}
}

// A GIF on a public board: the original may carry text (comment, XMP) in its extensions. Every size is
// a re-encoded copy without it.
func TestPublicBoardNeverServesAGIFAsItIs(t *testing.T) {
	f := newShareFixture(t)
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	id := f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "phone.gif", "image/gif", gifWithComment(t))
	mb.WaitThumbs()
	f.set(t, map[string]any{"public": true})
	base := "/api/mb/public/" + f.projA + "/files/" + id
	for _, u := range []string{base, base + "?thumb=hi", base + "?thumb=480x0"} {
		w := f.e.raw("GET", u)
		if w.Code != 200 {
			t.Fatalf("%s: %d", u, w.Code)
		}
		secretFree(t, u, w.Body.Bytes())
		if _, _, err := image.Decode(bytes.NewReader(w.Body.Bytes())); err != nil {
			t.Fatalf("%s: not an image: %v", u, err)
		}
	}
}

// When no clean copy can be made (the file does not decode), nothing leaves the server (fail closed).
func TestPublicBoardSendsNothingWhenTheCleanCopyFails(t *testing.T) {
	f := newShareFixture(t)
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	broken := append([]byte("GIF89a"), bytes.Repeat([]byte("SECRET-GPS "), 20)...)
	id := f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "broken.gif", "image/gif", broken)
	mb.WaitThumbs()
	f.set(t, map[string]any{"public": true})
	base := "/api/mb/public/" + f.projA + "/files/" + id
	for _, u := range []string{base, base + "?thumb=hi"} {
		w := f.e.raw("GET", u)
		if w.Code != 404 {
			t.Fatalf("%s: %d, want 404", u, w.Code)
		}
		secretFree(t, u, w.Body.Bytes())
	}
}

// The clean copy of an AVIF or GIF original is made once. A routine edit of the record (a note) must
// not delete it: the next visitor would wait for a new encode, and a request reading it would race
// the delete.
func TestRecordEditKeepsTheCleanCopy(t *testing.T) {
	avif, err := os.ReadFile("testdata/halves.avif")
	if err != nil {
		t.Fatal(err)
	}
	f := newShareFixture(t)
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	id := f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "a.avif", "image/avif", avif)
	mb.WaitThumbs()
	f.set(t, map[string]any{"public": true})
	if w := f.e.raw("GET", "/api/mb/public/"+f.projA+"/files/"+id); w.Code != 200 {
		t.Fatalf("first view: %d", w.Code)
	}
	copies := func() []string {
		fsys, err := f.e.app.NewFilesystem()
		if err != nil {
			t.Fatal(err)
		}
		defer fsys.Close()
		objs, err := fsys.List("mbinspirations/" + id + "/crops_")
		if err != nil {
			t.Fatal(err)
		}
		var keys []string
		for _, o := range objs {
			keys = append(keys, o.Key)
		}
		return keys
	}
	before := copies()
	if len(before) != 1 {
		t.Fatalf("clean copies after the first view: %v", before)
	}
	if code, out := f.e.json("PATCH", "/api/collections/inspirations/records/"+id, f.aTok, map[string]any{"note": "a new note"}); code != 200 {
		t.Fatalf("edit: %d %s", code, out)
	}
	mb.WaitThumbs()
	if after := copies(); len(after) != 1 || after[0] != before[0] {
		t.Fatalf("clean copy after an edit: %v, before %v", after, before)
	}
}
