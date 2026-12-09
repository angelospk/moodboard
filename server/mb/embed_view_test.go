package mb_test

import (
	"bytes"
	"image"
	"image/png"
	"image/color"
	"math"
	"testing"

	"moodboard/server/mb"
)

// The vector of an image comes from what the owner sees: the crop, and without the frame of a web
// page screenshot (white margins, a menu line). On the owner's library two full-page screenshots
// landed in "tall city buildings" only because of their white frame and menu.

func rgba(w, h int, at func(x, y int) color.Color) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, at(x, y))
		}
	}
	return img
}

var white = color.RGBA{255, 255, 255, 255}

// screenshot: a white page, a short dark menu line near the top, and a red photo in the middle.
func screenshot(x, y int) color.Color {
	switch {
	case y >= 4 && y <= 6 && x >= 10 && x < 40:
		return color.RGBA{20, 20, 20, 255}
	case x >= 10 && x < 190 && y >= 15 && y < 110:
		return red
	}
	return white
}

func near(a, b, tol int) bool { return a-b <= tol && b-a <= tol }

func TestTrimFrameFindsThePhotoInAPageScreenshot(t *testing.T) {
	r := mb.TrimFrame(rgba(200, 120, screenshot))
	if !near(r.Min.X, 10, 1) || !near(r.Min.Y, 15, 1) || !near(r.Max.X, 190, 1) || !near(r.Max.Y, 110, 1) {
		t.Fatalf("want about (10,15)-(190,110), got %v", r)
	}
}

func TestTrimFrameKeepsAPhotoWithoutFrame(t *testing.T) {
	full := image.Rect(0, 0, 160, 100)
	// Full-bleed gradient: no border colour to trim.
	g := rgba(160, 100, func(x, y int) color.Color { v := uint8(x); return color.RGBA{v, 255 - v, 90, 255} })
	if r := mb.TrimFrame(g); r != full {
		t.Fatalf("full-bleed photo trimmed to %v", r)
	}
	// Uniform sky on top and sides, ground at the bottom: the bottom edge is not frame, so keep it all.
	sky := rgba(160, 100, func(x, y int) color.Color {
		if y > 70 {
			return green
		}
		return color.RGBA{150, 190, 235, 255}
	})
	if r := mb.TrimFrame(sky); r != full {
		t.Fatalf("sky photo trimmed to %v", r)
	}
	// A thin frame that leaves almost everything: not worth a new picture.
	thin := rgba(160, 100, func(x, y int) color.Color {
		if x == 0 || y == 0 || x == 159 || y == 99 {
			return white
		}
		return red
	})
	if r := mb.TrimFrame(thin); r != full {
		t.Fatalf("1px frame trimmed to %v", r)
	}
}

func pngBytes(img image.Image) []byte {
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func uploadPicture(e *env, tok string, fields map[string]string, img image.Image) string {
	e.t.Helper()
	return e.uploadImage(tok, fields, pngBytes(img)).Id
}

func TestEmbedSeesThePhotoNotThePageAroundIt(t *testing.T) {
	f := newFakeEmbed(t)
	e, emb := embedEnv(t, f, mb.EmbedConfig{})
	u, tok := e.user("a@x.gr")
	e.setEmbed(u.Id, true)
	id := uploadPicture(e, tok, map[string]string{"user_id": u.Id}, rgba(200, 120, screenshot))
	e.settle(emb)
	v := e.vecOf(id)
	// The fake vector is the mean colour: the photo alone is pure red, the whole page is pinkish.
	if len(v) == 0 || v[0] < 0.97 || v[1] > 0.15 || v[2] > 0.15 {
		t.Fatalf("vector should be about red, got %v", v)
	}
}

func TestEmbedFollowsTheCrop(t *testing.T) {
	f := newFakeEmbed(t)
	e, emb := embedEnv(t, f, mb.EmbedConfig{})
	u, tok := e.user("a@x.gr")
	e.setEmbed(u.Id, true)
	half := rgba(64, 32, func(x, y int) color.Color {
		if x < 32 {
			return red
		}
		return blue
	})
	id := uploadPicture(e, tok, map[string]string{"user_id": u.Id}, half)
	e.settle(emb)
	if f.count() != 1 {
		t.Fatalf("want 1 call, got %d", f.count())
	}

	// A note changes nothing the model sees: no new call.
	if code, out := e.json("PATCH", "/api/collections/inspirations/records/"+id, tok, map[string]any{"note": "x"}); code != 200 {
		t.Fatalf("note: %d %s", code, out)
	}
	e.settle(emb)
	if f.count() != 1 {
		t.Fatalf("a note must not embed again, calls %d", f.count())
	}

	// The owner crops to the red half: the vector follows.
	if code, out := e.json("PATCH", "/api/collections/inspirations/records/"+id, tok, map[string]any{"crop": map[string]float64{"x": 0, "y": 0, "w": 0.5, "h": 1}}); code != 200 {
		t.Fatalf("crop: %d %s", code, out)
	}
	e.settle(emb)
	if f.count() != 2 {
		t.Fatalf("a new crop embeds again: calls %d", f.count())
	}
	v := e.vecOf(id)
	if len(v) == 0 || v[0] < 0.97 || v[2] > 0.15 {
		t.Fatalf("cropped to red, got %v", v)
	}

	// Backfill finds nothing more to do.
	emb.Backfill()
	e.settle(emb)
	if f.count() != 2 {
		t.Fatalf("backfill re-embedded a current vector: calls %d", f.count())
	}
}

func TestEmbedBackfillRedoesVectorsMadeBeforeTheView(t *testing.T) {
	f := newFakeEmbed(t)
	e, emb := embedEnv(t, f, mb.EmbedConfig{})
	u, tok := e.user("a@x.gr")
	e.setEmbed(u.Id, true)
	id := uploadPicture(e, tok, map[string]string{"user_id": u.Id}, rgba(16, 16, func(int, int) color.Color { return red }))
	e.settle(emb)
	// A row from before this change has no basis.
	row := e.featuresOf(id)
	row.Set("basis", "")
	if err := e.app.Save(row); err != nil {
		t.Fatal(err)
	}
	emb.Backfill()
	e.settle(emb)
	if f.count() != 2 {
		t.Fatalf("an old vector is made again once: calls %d", f.count())
	}
	emb.Backfill()
	e.settle(emb)
	if f.count() != 2 {
		t.Fatalf("only once: calls %d", f.count())
	}
	if v := e.vecOf(id); math.Abs(float64(v[0])-1) > 1e-3 {
		t.Fatalf("vector %v", v)
	}
}
