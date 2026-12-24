package mb

import (
	"context"
	"encoding/json"
	"image"
	"image/color"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestGeminiPostRetryRespectsContextCancellation(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(40 * time.Millisecond)
		cancel()
	}()
	start := time.Now()
	_, err := geminiPostRetry(ctx, srv.Client(), "k", srv.URL, []byte(`{}`), 5*time.Second)
	elapsed := time.Since(start)
	if err == nil || ctx.Err() == nil {
		t.Fatalf("expected context cancellation error, got %v", err)
	}
	if elapsed > time.Second {
		t.Fatalf("retry did not abort promptly on cancel: %v", elapsed)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 HTTP call before cancellation, got %d", got)
	}
}

func TestGenerateJSONSetsCostControls(t *testing.T) {
	var captured []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		captured, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"{\"level\":\"A\",\"tags\":[\"x\"]}"}]}}]}`))
	}))
	defer srv.Close()

	l := &Labeler{
		cfg:    AIConfig{Key: "k", Model: "m", BaseURL: srv.URL, RetryDelay: time.Millisecond},
		client: srv.Client(),
	}
	if _, err := l.generateJSON(context.Background(), []any{map[string]any{"text": "hi"}}, map[string]any{"type": "object"}, 1024); err != nil {
		t.Fatal(err)
	}
	var payload struct {
		GenerationConfig struct {
			MediaResolution string `json:"mediaResolution"`
			MaxOutputTokens int    `json:"maxOutputTokens"`
			ThinkingConfig  struct {
				ThinkingLevel string `json:"thinkingLevel"`
			} `json:"thinkingConfig"`
		} `json:"generationConfig"`
	}
	if err := json.Unmarshal(captured, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.GenerationConfig.MediaResolution != "MEDIA_RESOLUTION_LOW" {
		t.Fatalf("mediaResolution = %q, want MEDIA_RESOLUTION_LOW", payload.GenerationConfig.MediaResolution)
	}
	if payload.GenerationConfig.ThinkingConfig.ThinkingLevel != "low" {
		t.Fatalf("thinkingLevel = %q, want low", payload.GenerationConfig.ThinkingConfig.ThinkingLevel)
	}
	if payload.GenerationConfig.MaxOutputTokens != 1024 {
		t.Fatalf("maxOutputTokens = %d, want 1024", payload.GenerationConfig.MaxOutputTokens)
	}
}

func TestUnorientRectParity(t *testing.T) {
	// Non-square image with unique color per pixel catches any axis flip or rotation bug.
	const w, h = 12, 8
	src := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			src.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 20), G: uint8(y * 30), B: uint8((x + y) * 10), A: 255})
		}
	}
	// Asymmetric crop rectangle in display coordinates.
	crop := cropRect{X: 0.25, Y: 0.125, W: 0.5, H: 0.5}
	px := func(v, size float64, lo int) int {
		return lo + int(math.Round(math.Min(math.Max(v, 0), 1)*size))
	}
	for _, o := range []int{1, 2, 3, 4, 5, 6, 7, 8} {
		// Reference: upright first, then crop.
		up := upright(src, o)
		ub := up.Bounds()
		refRect := image.Rect(px(crop.X, float64(ub.Dx()), ub.Min.X), px(crop.Y, float64(ub.Dy()), ub.Min.Y),
			px(crop.X+crop.W, float64(ub.Dx()), ub.Min.X), px(crop.Y+crop.H, float64(ub.Dy()), ub.Min.Y))
		ref := up.(interface {
			SubImage(image.Rectangle) image.Image
		}).SubImage(refRect)

		// Optimized: compute display integer rect first, map back via unorientPixelRect, crop raw, then upright.
		rawRect := unorientPixelRect(refRect, w, h, o).Add(src.Bounds().Min)
		got := upright(src.SubImage(rawRect), o)

		if got.Bounds().Dx() != ref.Bounds().Dx() || got.Bounds().Dy() != ref.Bounds().Dy() {
			t.Fatalf("orientation %d: size mismatch got %v, want %v", o, got.Bounds().Size(), ref.Bounds().Size())
		}
		for y := 0; y < ref.Bounds().Dy(); y++ {
			for x := 0; x < ref.Bounds().Dx(); x++ {
				gc := color.NRGBAModel.Convert(got.At(got.Bounds().Min.X+x, got.Bounds().Min.Y+y))
				wc := color.NRGBAModel.Convert(ref.At(ref.Bounds().Min.X+x, ref.Bounds().Min.Y+y))
				if gc != wc {
					t.Fatalf("orientation %d pixel (%d,%d): got %v, want %v", o, x, y, gc, wc)
				}
			}
		}
	}
}
