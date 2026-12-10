package mb_test

import (
	"encoding/json"
	"strings"
	"testing"

	"moodboard/server/mb"
)

// The Worker resolves every image of a public board in one call: the same answer per image as the
// per-image resolver, behind the same secret, never a bucket key for a cropped image.
func TestPublicBoardResolver(t *testing.T) {
	mb.EnableResolver("s3cret")
	t.Cleanup(func() { mb.EnableResolver("") })
	f, cropped := croppedFixture(t)
	e := f.e
	mb.WaitThumbs()
	url := "/api/mb/public/" + f.projA + "/src"
	good := map[string]string{"X-MB-Resolve": "s3cret"}

	for _, h := range []map[string]string{nil, {"X-MB-Resolve": ""}, {"X-MB-Resolve": "wrong"}, {"X-MB-Resolve": "s3cret2"}} {
		if w := e.rawWith("GET", url, h); w.Code != 404 {
			t.Fatalf("bad secret, headers %v: %d", h, w.Code)
		}
	}
	if w := e.rawWith("GET", url+"?secret=s3cret", nil); w.Code != 404 {
		t.Fatalf("secret as query parameter: %d", w.Code)
	}

	w := e.rawWith("GET", url, good)
	if w.Code != 200 {
		t.Fatalf("board resolve: %d %s", w.Code, w.Body.String())
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control %q", cc)
	}
	var got map[string]struct{ Key, Thumb, Ver string }
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("want 2 images (board A only), got %d: %s", len(got), w.Body.String())
	}
	for _, other := range []string{f.insB, f.insX} {
		if _, ok := got[other]; ok {
			t.Fatalf("image %s of another board is listed", other)
		}
	}
	for id, src := range got {
		key, thumb, ver := resolve(t, f, id)
		if src.Key != key || src.Thumb != thumb || src.Ver != ver {
			t.Fatalf("%s: board %+v, per-image {%q %q %q}", id, src, key, thumb, ver)
		}
	}
	if c := got[cropped]; c.Key != "" || c.Thumb != "" || c.Ver == "" {
		t.Fatalf("cropped image names bucket keys: %+v", c)
	}
	if p := got[f.insA]; !strings.HasPrefix(p.Thumb, "mbinspirations/"+f.insA+"/thumbs_") {
		t.Fatalf("plain image thumb %q", p.Thumb)
	}

	// A private board and an unknown board: 404.
	if w := e.rawWith("GET", "/api/mb/public/"+f.projB+"/src", good); w.Code != 404 {
		t.Fatalf("private board: %d", w.Code)
	}
	if w := e.rawWith("GET", "/api/mb/public/nope/src", good); w.Code != 404 {
		t.Fatalf("unknown board: %d", w.Code)
	}
	f.set(t, map[string]any{"public": false})
	if w := e.rawWith("GET", url, good); w.Code != 404 {
		t.Fatalf("after the board went private: %d", w.Code)
	}
}
