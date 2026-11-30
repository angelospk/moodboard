package mb_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"moodboard/server/mb"
)

// The tests below use only loopback servers: every one must be refused before any bytes are read.
func TestFetchImageRejectsBadURLs(t *testing.T) {
	for _, raw := range []string{"http://example.com/a.png", "ftp://example.com/a.png", "file:///etc/passwd", "https://", "::bad", ""} {
		if _, _, err := mb.FetchImage(context.Background(), raw); err == nil || !strings.Contains(err.Error(), "https") {
			t.Errorf("FetchImage(%q): want https error, got %v", raw, err)
		}
	}
}

func TestFetchImageRefusesLoopbackHost(t *testing.T) {
	hit := false
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit = true
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte("x"))
	}))
	defer srv.Close()
	_, _, err := mb.FetchImage(context.Background(), srv.URL+"/a.png")
	if err == nil || !strings.Contains(err.Error(), "not public") {
		t.Fatalf("want 'not public' error, got %v", err)
	}
	if hit {
		t.Fatal("the loopback server must never be reached")
	}
}
