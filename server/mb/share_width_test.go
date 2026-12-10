package mb_test

import (
	"encoding/json"
	"image/color"
	"testing"

	"moodboard/server/mb"
)

// The board JSON names each picture's version, the same one the Worker's resolver gives, so image
// URLs can carry it (?v=) and a cached copy answers without a call to this server.
func TestPublicBoardNamesEachPictureVersion(t *testing.T) {
	mb.EnableResolver("s3cret")
	t.Cleanup(func() { mb.EnableResolver("") })
	f, _ := croppedFixture(t)
	var board struct {
		Inspirations []struct{ Id, Ver string }
	}
	if err := json.Unmarshal([]byte(f.view(t, 200)), &board); err != nil {
		t.Fatal(err)
	}
	if len(board.Inspirations) != 2 {
		t.Fatalf("want 2 inspirations, got %d", len(board.Inspirations))
	}
	for _, it := range board.Inspirations {
		_, _, want := resolve(t, f, it.Id)
		if it.Ver == "" || it.Ver != want {
			t.Fatalf("%s: board ver %q, resolver ver %q", it.Id, it.Ver, want)
		}
	}
	// It is an opaque hash: no file name, no crop numbers.
	mustLack(t, f.view(t, 200), `"x":0.5,"y":0,"w":0.5`)
}

// ?w=480 (the Worker's card size) serves the same 480 px thumbnail as ?thumb=480x0, cropped or not.
func TestPublicFileServesThumbnailForW480(t *testing.T) {
	f := newShareFixture(t)
	f.set(t, map[string]any{"public": true})
	owner, err := f.e.app.FindRecordById("inspirations", f.insA)
	if err != nil {
		t.Fatal(err)
	}
	big := pngOf(1200, 600, func(x, _ int) color.Color { return color.RGBA{uint8(x % 256), 80, 160, 255} })
	plain := f.e.uploadImage(f.aTok, map[string]string{"user_id": owner.GetString("user_id"), "project_id": f.projA}, big)
	crop := f.e.uploadImage(f.aTok, map[string]string{"user_id": owner.GetString("user_id"), "project_id": f.projA,
		"crop": `{"x":0,"y":0,"w":1,"h":1}`}, big)
	mb.WaitThumbs()
	for _, id := range []string{plain.Id, crop.Id} {
		base := "/api/mb/public/" + f.projA + "/files/" + id
		if w := decoded(t, f.e, base).Bounds().Dx(); w <= 480 {
			t.Fatalf("%s: full image is %d px wide, want > 480", id, w)
		}
		for _, u := range []string{base + "?thumb=480x0", base + "?w=480", base + "?w=480&v=0123456789abcdef"} {
			if w := decoded(t, f.e, u).Bounds().Dx(); w > 480 {
				t.Fatalf("%s: %d px wide, want <= 480", u, w)
			}
		}
	}
}
