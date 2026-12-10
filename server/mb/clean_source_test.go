package mb_test

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"io"
	"os"
	"strings"
	"testing"

	"moodboard/server/mb"
)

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

// animatedGIF has three frames (delays 10, 20, 30, looping forever), an XMP application extension and a
// comment, both holding a sentinel.
func animatedGIF(t *testing.T) []byte {
	t.Helper()
	pal := []color.Color{color.RGBA{255, 0, 0, 255}, color.RGBA{0, 0, 255, 255}}
	g := &gif.GIF{LoopCount: 0}
	for i := 0; i < 3; i++ {
		img := image.NewPaletted(image.Rect(0, 0, 40, 20), pal)
		for p := range img.Pix {
			img.Pix[p] = uint8((i + p) % 2)
		}
		g.Image = append(g.Image, img)
		g.Delay = append(g.Delay, 10*(i+1))
	}
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, g); err != nil {
		t.Fatal(err)
	}
	b := buf.Bytes()
	xmp := append([]byte{0x21, 0xFF, 0x0B}, "XMP DataXMP"...)
	xmp = append(append(xmp, 14), "SECRET-XMP-GPS"...)
	xmp = append(xmp, 0x00)
	comment := append([]byte{0x21, 0xFE, 14}, "SECRET-COMMENT"...)
	comment = append(comment, 0x00)
	return append(append(append(append([]byte{}, b[:len(b)-1]...), xmp...), comment...), 0x3B)
}

// apngWithText is a PNG with an animation control chunk (acTL) and a text chunk holding a sentinel.
func apngWithText() []byte {
	const sigAndIHDR = 8 + 12 + 13
	out := append([]byte{}, png1x1[:sigAndIHDR]...)
	out = append(out, pngChunk("acTL", []byte{0, 0, 0, 1, 0, 0, 0, 0})...)
	out = append(out, pngChunk("tEXt", []byte("Comment\x00SECRET-APNG"))...)
	return append(out, png1x1[sigAndIHDR:]...)
}

// The Worker resizes from the bucket only what the server has cleaned: the resolver never hands out the
// key of an original (it may hold GPS, camera data or text, and Cloudflare may pass a file through
// untransformed, e.g. a large animation). Before the first view there is no clean copy (key ""); the
// first view through the old path makes it, and from then on the resolver names it.
func TestResolverHandsOutOnlyCleanCopies(t *testing.T) {
	avif, err := os.ReadFile("testdata/halves.avif")
	if err != nil {
		t.Fatal(err)
	}
	f := newShareFixture(t)
	f.set(t, map[string]any{"public": true})
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	fields := map[string]string{"user_id": alice.Id, "project_id": f.projA}
	ids := map[string]string{
		"jpeg":         f.e.uploadFile(f.aTok, fields, "a.jpg", "image/jpeg", withSegments(plainJPEG(t), seg(0xE1, exifPayload(6, false, "SECRET-GPS")))),
		"animated png": f.e.uploadFile(f.aTok, fields, "a.png", "image/png", png1x1),
		"animated gif": f.e.uploadFile(f.aTok, fields, "a.gif", "image/gif", animatedGIF(t)),
		"avif":         f.e.uploadFile(f.aTok, fields, "a.avif", "image/avif", avif),
	}
	mb.WaitThumbs()
	mb.EnableResolver("s3cret")
	t.Cleanup(func() { mb.EnableResolver("") })
	fsys, err := f.e.app.NewFilesystem()
	if err != nil {
		t.Fatal(err)
	}
	defer fsys.Close()
	// The upload check refuses an APNG; an imported record may still hold one: put it in storage directly.
	if r, err := f.e.app.FindRecordById("inspirations", ids["animated png"]); err != nil {
		t.Fatal(err)
	} else if err := fsys.Upload(apngWithText(), r.BaseFilesPath()+"/"+r.GetString("image")); err != nil {
		t.Fatal(err)
	}
	for kind, id := range ids {
		r, err := f.e.app.FindRecordById("inspirations", id)
		if err != nil {
			t.Fatal(err)
		}
		base, original := r.BaseFilesPath(), r.BaseFilesPath()+"/"+r.GetString("image")
		key, thumb, ver := resolve(t, f, id)
		if key != "" || ver == "" || thumb != "" && !strings.HasPrefix(thumb, base+"/thumbs_") {
			t.Fatalf("%s before a view: key %q thumb %q ver %q", kind, key, thumb, ver)
		}
		if w := f.e.raw("GET", "/api/mb/public/"+f.projA+"/files/"+id); w.Code != 200 {
			t.Fatalf("%s view: %d", kind, w.Code)
		}
		key, _, _ = resolve(t, f, id)
		if key == original || !strings.HasPrefix(key, base+"/crops_") {
			t.Fatalf("%s after a view: key %q", kind, key)
		}
		rd, err := fsys.GetReader(key)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(rd)
		rd.Close()
		secretFree(t, kind, body)
		switch kind {
		case "animated png":
			if !bytes.Contains(body, []byte("acTL")) {
				t.Fatalf("the clean APNG lost its animation")
			}
		case "animated gif":
			if g, err := gif.DecodeAll(bytes.NewReader(body)); err != nil || len(g.Image) != 3 {
				t.Fatalf("the clean GIF lost its frames: %v", err)
			}
		}
	}
}

// A GIF on a public board: the original may carry text (comment, XMP) in its extensions. Every size is
// a copy without it, and the full image keeps its frames.
func TestPublicBoardNeverServesAGIFAsItIs(t *testing.T) {
	f := newShareFixture(t)
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	id := f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "phone.gif", "image/gif", animatedGIF(t))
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
	// The full image keeps its animation: every frame, its delay and the loop.
	for _, u := range []string{base, base + "?thumb=hi"} {
		g, err := gif.DecodeAll(bytes.NewReader(f.e.raw("GET", u).Body.Bytes()))
		if err != nil || len(g.Image) != 3 || g.Delay[2] != 30 || g.LoopCount != 0 {
			t.Fatalf("%s: animation lost: %v", u, err)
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

// A visitor who opens a public board makes the server prepare the clean copies of its images in the
// background, so the Worker resizes them from the bucket instead of streaming the originals (a 10 MB PNG
// took 25 s through the home connection). A private board's images get nothing.
func TestPublicBoardViewPreparesCleanCopies(t *testing.T) {
	f := newShareFixture(t)
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	id := f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "a.jpg", "image/jpeg",
		withSegments(plainJPEG(t), seg(0xE1, exifPayload(6, false, "SECRET-GPS"))))
	mb.WaitThumbs()
	mb.EnableResolver("s3cret")
	t.Cleanup(func() { mb.EnableResolver("") })
	f.set(t, map[string]any{"public": true})
	if key, _, _ := resolve(t, f, id); key != "" {
		t.Fatalf("clean copy before any view: %q", key)
	}
	if w := f.e.raw("GET", "/api/mb/public/"+f.projA); w.Code != 200 {
		t.Fatalf("board: %d", w.Code)
	}
	mb.WaitThumbs()
	key, _, _ := resolve(t, f, id)
	if !strings.Contains(key, "/crops_") {
		t.Fatalf("board view made no clean copy: key %q", key)
	}
}

// At start the server prepares the missing clean copies of every image on a public board, and only those.
func TestBackfillCleanCopiesOnlyOfPublicBoards(t *testing.T) {
	f := newShareFixture(t)
	alice, _ := f.e.app.FindAuthRecordByEmail("users", "alice@x.gr")
	pub := f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "a.jpg", "image/jpeg", plainJPEG(t))
	mb.WaitThumbs()
	f.set(t, map[string]any{"public": true})
	if n := mb.BackfillClean(f.e.app, 0, nil); n != 2 { // the fixture's image and this one
		t.Fatalf("made %d clean copies, want 2", n)
	}
	mb.EnableResolver("s3cret")
	t.Cleanup(func() { mb.EnableResolver("") })
	if key, _, _ := resolve(t, f, pub); !strings.Contains(key, "/crops_") {
		t.Fatalf("no clean copy after backfill: %q", key)
	}
	if n := mb.BackfillClean(f.e.app, 0, nil); n != 0 {
		t.Fatalf("second run made %d, want 0", n)
	}
	f.set(t, map[string]any{"public": false})
	f.e.uploadFile(f.aTok, map[string]string{"user_id": alice.Id, "project_id": f.projA}, "b.jpg", "image/jpeg", plainJPEG(t))
	mb.WaitThumbs()
	if n := mb.BackfillClean(f.e.app, 0, nil); n != 0 {
		t.Fatalf("private board got %d clean copies", n)
	}
}
