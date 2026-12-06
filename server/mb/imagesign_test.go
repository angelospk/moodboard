package mb_test

import (
	"encoding/json"
	"net/url"
	"strconv"
	"testing"
	"time"

	"moodboard/server/mb"
)

// The same vectors are pinned in worker/test/signed.test.js: the backend signs, the Worker checks.
// The signed path is the storage key, not a URL encoding of it: Go and the browser encode names
// differently (url.PathEscape keeps "+" and "&", encodeURIComponent does not), and the Worker decodes
// the path before it checks.
func TestSignImagePathMatchesTheWorker(t *testing.T) {
	for path, want := range map[string]string{
		"/mbinspirations/rec1abc/image_x1.png":  "XSI1j8_g5X2dIQ1ElQnfbGJ-PobMk3Io9bPTNDVfBcs",
		"/mbinspirations/rec1abc/a+b (1)&c.png": "O1SMBjm8RSOIVCM2620Nx3wBRO2GPoOPefGIeBPWRKc",
	} {
		if got := mb.SignImagePath("s3cret", path, 2000000000); got != want {
			t.Fatalf("%s: signature %q, want %q", path, got, want)
		}
	}
}

func TestSignedImageURLs(t *testing.T) {
	f := newShareFixture(t)
	e := f.e
	route := "/api/mb/images/signed"
	body := map[string]any{"ids": []string{f.insA, f.insB, "nosuchid1234567"}}

	if code, _ := e.json("POST", route, "", body); code != 401 {
		t.Fatalf("anonymous: %d", code)
	}

	// Off (no secret): an empty answer, so the app keeps its plain URLs.
	mb.EnableImageSigning("")
	if code, out := e.json("POST", route, f.aTok, body); code != 200 || out != "{}" {
		t.Fatalf("signing off: %d %s", code, out)
	}

	mb.EnableImageSigning("s3cret")
	t.Cleanup(func() { mb.EnableImageSigning("") })
	code, out := e.json("POST", route, f.aTok, body)
	if code != 200 {
		t.Fatalf("sign: %d %s", code, out)
	}
	var got map[string]string
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("want the owner's 2 images only: %s", out)
	}
	now := time.Now().Unix()
	for _, id := range []string{f.insA, f.insB} {
		rec, err := e.app.FindRecordById("inspirations", id)
		if err != nil {
			t.Fatal(err)
		}
		// Keyed by the signed file ("<id>/<file>"): after the file is replaced, the app must not reuse it.
		q, err := url.ParseQuery(got[id+"/"+rec.GetString("image")])
		if err != nil {
			t.Fatal(err)
		}
		exp, _ := strconv.ParseInt(q.Get("exp"), 10, 64)
		// Valid 12-24 hours, on a 12-hour step: the URL stays the same for hours, so the browser cache works.
		if exp <= now+12*3600-5 || exp > now+24*3600 || exp%(12*3600) != 0 {
			t.Fatalf("exp %d (now %d)", exp, now)
		}
		if want := mb.SignImagePath("s3cret", "/mbinspirations/"+id+"/"+rec.GetString("image"), exp); q.Get("sig") != want {
			t.Fatalf("sig %q, want %q", q.Get("sig"), want)
		}
	}

	// A stored name with characters Go and the browser encode differently ("+", "&", a space; an
	// imported record may have one) is signed as it is stored.
	odd := "a+b (1)&c.png"
	if _, err := e.app.DB().NewQuery("UPDATE inspirations SET image = {:n} WHERE id = {:id}").Bind(map[string]any{"n": odd, "id": f.insA}).Execute(); err != nil {
		t.Fatal(err)
	}
	_, out = e.json("POST", route, f.aTok, map[string]any{"ids": []string{f.insA}})
	got = nil
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	q, _ := url.ParseQuery(got[f.insA+"/"+odd])
	exp, _ := strconv.ParseInt(q.Get("exp"), 10, 64)
	if want := mb.SignImagePath("s3cret", "/mbinspirations/"+f.insA+"/"+odd, exp); q.Get("sig") != want || want == "" {
		t.Fatalf("odd name: %s", out)
	}

	// Another user gets nothing for alice's images.
	if code, out := e.json("POST", route, f.bTok, body); code != 200 || out != "{}" {
		t.Fatalf("other user: %d %s", code, out)
	}

	// A bounded request.
	many := make([]string, 2001)
	for i := range many {
		many[i] = "x"
	}
	if code, _ := e.json("POST", route, f.aTok, map[string]any{"ids": many}); code != 400 {
		t.Fatalf("too many ids: %d", code)
	}
}
