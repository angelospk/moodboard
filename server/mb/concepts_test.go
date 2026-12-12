package mb_test

import (
	"encoding/json"
	"fmt"
	"image/color"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"

	"moodboard/server/mb"
)

// Concepts: the map can group a project's images by how they look (their vectors), not by tag.
// GET /api/mb/concepts computes the groups (no model call). POST /api/mb/concepts/name names the
// groups that have no name yet, in one model call, and keeps the names for the next time.

type conceptMember struct {
	ID     string  `json:"id"`
	Fit    float64 `json:"fit"`
	Weak   bool    `json:"weak"`
	Pinned bool    `json:"pinned"`
}

type conceptGroup struct {
	Key     string          `json:"key"`
	Anchor  string          `json:"anchor"`
	Name    string          `json:"name"`
	Why     string          `json:"why"`
	Members []conceptMember `json:"members"`
}

type conceptsAnswer struct {
	Enabled  bool           `json:"enabled"`
	AI       bool           `json:"ai"`
	K        int            `json:"k"`
	Groups   []conceptGroup `json:"groups"`
	Unplaced []string       `json:"unplaced"`
	Pending  []string       `json:"pending"`
	Tokens   int            `json:"tokens"`
}

type conceptsFixture struct {
	e       *env
	emb     *mb.Embedder
	gem     *fakeGemini
	uid     string
	tok     string
	project string
	family  map[string]string // inspiration id -> "red" | "green" | "blue"
}

// Three clear families of four images (the fake vector is the mean colour), plus Bob's images.
const threeNames = `[{"group":1,"name":"Πρώτη","why":"α"},{"group":2,"name":"Δεύτερη","why":"β"},{"group":3,"name":"Τρίτη","why":"γ"}]`

func conceptsSetup(t *testing.T, reply string, aiLimit int) *conceptsFixture {
	t.Helper()
	fe := newFakeEmbed(t)
	e, emb := embedEnv(t, fe, mb.EmbedConfig{})
	// The fixture uploads ~23 images in a burst; PocketBase's default
	// *:create limit (20 per 5 s) is not what these tests check.
	s := e.app.Settings()
	s.RateLimits.Enabled = false
	if err := e.app.Save(s); err != nil {
		t.Fatal(err)
	}
	gem := newFakeGemini(t, reply)
	mb.EnableAI(e.app, mb.AIConfig{Key: "test-key", Model: "gemini-test", BaseURL: gem.srv.URL, DailyLimit: aiLimit})
	u, tok := e.user("alice@x.gr")
	e.setEmbed(u.Id, true)
	project := e.record("projects", map[string]any{"user_id": u.Id, "name": "Σπίτι"}).Id
	fx := &conceptsFixture{e: e, emb: emb, gem: gem, uid: u.Id, tok: tok, project: project, family: map[string]string{}}
	for i := 0; i < 4; i++ {
		d := uint8(i * 12)
		fx.add("red", color.RGBA{255, d, d, 255})
		fx.add("green", color.RGBA{d, 255, d, 255})
		fx.add("blue", color.RGBA{d, d, 255, 255})
	}
	b, bTok := e.user("bob@x.gr")
	e.setEmbed(b.Id, true)
	bp := e.record("projects", map[string]any{"user_id": b.Id, "name": "Bobs"}).Id
	for i := 0; i < 6; i++ {
		e.uploadImage(bTok, map[string]string{"user_id": b.Id, "project_id": bp}, solid(16, 16, red))
	}
	e.settle(emb)
	return fx
}

func (fx *conceptsFixture) add(family string, c color.Color) string {
	r := fx.e.uploadImage(fx.tok, map[string]string{"user_id": fx.uid, "project_id": fx.project}, solid(16, 16, c))
	fx.family[r.Id] = family
	return r.Id
}

func (fx *conceptsFixture) get(k int) (int, conceptsAnswer) {
	fx.e.t.Helper()
	code, out := fx.e.req("GET", fmt.Sprintf("/api/mb/concepts?project=%s&k=%d", fx.project, k), fx.tok, nil, "")
	var a conceptsAnswer
	if code == 200 {
		if err := json.Unmarshal([]byte(out), &a); err != nil {
			fx.e.t.Fatalf("answer %s: %v", out, err)
		}
	}
	return code, a
}

func (fx *conceptsFixture) name(k int, lang string) (int, conceptsAnswer, string) {
	fx.e.t.Helper()
	r := newRequest("POST", fmt.Sprintf("/api/mb/concepts/name?project=%s&k=%d", fx.project, k), fx.tok, lang)
	code, out := fx.e.serve(r)
	var a conceptsAnswer
	if code == 200 {
		if err := json.Unmarshal([]byte(out), &a); err != nil {
			fx.e.t.Fatalf("answer %s: %v", out, err)
		}
	}
	return code, a, out
}

func newRequest(method, url, tok, lang string) *http.Request {
	r := httptest.NewRequest(method, url, nil)
	r.Header.Set("Authorization", tok)
	r.Header.Set("Accept-Language", lang)
	return r
}

func (e *env) serve(r *http.Request) (int, string) {
	w := httptest.NewRecorder()
	e.mux.ServeHTTP(w, r)
	return w.Code, w.Body.String()
}

// groupOf finds the group that holds id.
func groupOf(a conceptsAnswer, id string) *conceptGroup {
	for gi := range a.Groups {
		for _, m := range a.Groups[gi].Members {
			if m.ID == id {
				return &a.Groups[gi]
			}
		}
	}
	return nil
}

func TestConceptsGroupImagesByHowTheyLook(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	code, a := fx.get(3)
	if code != 200 || !a.Enabled || a.K != 3 || len(a.Groups) != 3 {
		t.Fatalf("want 3 groups: %d %+v", code, a)
	}
	seen := 0
	for _, g := range a.Groups {
		if len(g.Members) != 4 {
			t.Fatalf("each family is one group of 4: %+v", g)
		}
		fam := fx.family[g.Members[0].ID]
		for i, m := range g.Members {
			seen++
			if fx.family[m.ID] != fam {
				t.Fatalf("group mixes %s and %s", fam, fx.family[m.ID])
			}
			if m.Fit > 1.0001 || m.Fit < -1.0001 || m.Pinned {
				t.Fatalf("member %+v", m)
			}
			if i > 0 && m.Fit > g.Members[i-1].Fit+1e-9 {
				t.Fatalf("members best fit first: %+v", g.Members)
			}
		}
		if g.Key == "" || g.Anchor == "" || groupOf(a, g.Anchor) != &a.Groups[indexOf(a, g)] {
			t.Fatalf("a group's anchor is one of its members: %+v", g)
		}
		if g.Name != "" {
			t.Fatalf("no names before naming: %+v", g)
		}
	}
	if seen != 12 {
		t.Fatalf("only Alice's 12 images, got %d", seen)
	}
	// The same data gives the same groups.
	_, b := fx.get(3)
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatalf("not deterministic:\n%s\n%s", ja, jb)
	}
}

func indexOf(a conceptsAnswer, g conceptGroup) int {
	for i := range a.Groups {
		if a.Groups[i].Key == g.Key {
			return i
		}
	}
	return -1
}

func TestConceptsRefusals(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	// Another user's project.
	_, bobTok := fx.e.user("carol@x.gr")
	if code, _ := fx.e.req("GET", "/api/mb/concepts?project="+fx.project, bobTok, nil, ""); code != 404 {
		t.Fatalf("someone else's project: %d", code)
	}
	if code, _ := fx.e.req("GET", "/api/mb/concepts?project="+fx.project, "", nil, ""); code != 401 {
		t.Fatalf("signed out: %d", code)
	}
	// k is kept between 2 and half the images.
	if _, a := fx.get(50); len(a.Groups) > 6 || a.K > 6 {
		t.Fatalf("k=50 on 12 images: k %d, %d groups", a.K, len(a.Groups))
	}
	if _, a := fx.get(1); a.K != 2 || len(a.Groups) != 2 {
		t.Fatalf("k=1 becomes 2: k %d, %d groups", a.K, len(a.Groups))
	}
	// Too few images: nothing to group.
	small := fx.e.record("projects", map[string]any{"user_id": fx.uid, "name": "Μικρό"}).Id
	for i := 0; i < 5; i++ {
		fx.e.uploadImage(fx.tok, map[string]string{"user_id": fx.uid, "project_id": small}, solid(16, 16, red))
	}
	fx.e.settle(fx.emb)
	code, out := fx.e.req("GET", "/api/mb/concepts?project="+small+"&k=2", fx.tok, nil, "")
	var a conceptsAnswer
	_ = json.Unmarshal([]byte(out), &a)
	if code != 200 || !a.Enabled || len(a.Groups) != 0 {
		t.Fatalf("5 images: %d %s", code, out)
	}
	// Without the embedding consent there are no vectors to group.
	fx.e.setEmbed(fx.uid, false)
	if _, a := fx.get(3); a.Enabled || len(a.Groups) != 0 {
		t.Fatalf("no consent: %+v", a)
	}
}

func TestConceptsPinnedImageStaysWithItsAnchor(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	var redID, blueID string
	for id, f := range fx.family {
		if f == "red" && redID == "" {
			redID = id
		}
		if f == "blue" && blueID == "" {
			blueID = id
		}
	}
	if code, out := fx.e.json("PATCH", "/api/collections/inspirations/records/"+redID, fx.tok, map[string]any{"group_with": blueID}); code != 200 {
		t.Fatalf("pin: %d %s", code, out)
	}
	_, a := fx.get(3)
	g := groupOf(a, redID)
	if g == nil || g != groupOf(a, blueID) {
		t.Fatalf("the red image moved to the blue group: %+v", a.Groups)
	}
	for _, m := range g.Members {
		if m.ID == redID && (!m.Pinned || m.Weak) {
			t.Fatalf("pinned member: %+v", m)
		}
	}
	// The pin can only point at the owner's own images.
	var bobImg string
	recs, _ := fx.e.app.FindRecordsByFilter("inspirations", "user_id != {:u}", "", 1, 0, map[string]any{"u": fx.uid})
	bobImg = recs[0].Id
	if code, _ := fx.e.json("PATCH", "/api/collections/inspirations/records/"+redID, fx.tok, map[string]any{"group_with": bobImg}); code != 400 {
		t.Fatalf("a pin to another user's image: %d", code)
	}
	// Clearing it lets the image find its own group again.
	if code, out := fx.e.json("PATCH", "/api/collections/inspirations/records/"+redID, fx.tok, map[string]any{"group_with": ""}); code != 200 {
		t.Fatalf("unpin: %d %s", code, out)
	}
	_, a = fx.get(3)
	if g := groupOf(a, redID); fx.family[g.Anchor] != "red" {
		t.Fatalf("unpinned image back with the reds: %+v", g)
	}
}

func TestConceptsPinCycleKeepsBothTogether(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	var redID, blueID string
	for id, f := range fx.family {
		if f == "red" && redID == "" {
			redID = id
		}
		if f == "blue" && blueID == "" {
			blueID = id
		}
	}
	for _, p := range [][2]string{{redID, blueID}, {blueID, redID}} {
		if code, out := fx.e.json("PATCH", "/api/collections/inspirations/records/"+p[0], fx.tok, map[string]any{"group_with": p[1]}); code != 200 {
			t.Fatalf("pin: %d %s", code, out)
		}
	}
	_, a := fx.get(3)
	if g := groupOf(a, redID); g == nil || g != groupOf(a, blueID) {
		t.Fatalf("a pin cycle split (or swapped) the two images: %+v", a.Groups)
	}
}

func TestConceptsMarkImagesThatFitNowhere(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	gray := fx.add("gray", color.RGBA{128, 128, 128, 255})
	fx.e.settle(fx.emb)
	_, a := fx.get(3)
	g := groupOf(a, gray)
	if g == nil {
		t.Fatalf("every image is in a group: %+v", a)
	}
	for _, m := range g.Members {
		if m.ID == gray && !m.Weak {
			t.Fatalf("gray fits no family: %+v", m)
		}
		if m.ID != gray && m.Weak {
			t.Fatalf("a family member is not weak: %+v", m)
		}
	}
	// It goes last in its group.
	if last := g.Members[len(g.Members)-1]; last.ID != gray {
		t.Fatalf("weak image last: %+v", g.Members)
	}
}

func TestConceptsNamesComeFromOneCallAndAreKept(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	code, a, out := fx.name(3, "el")
	if code != 200 || !a.AI || fx.gem.count() != 1 {
		t.Fatalf("one naming call: %d calls %d %s", code, fx.gem.count(), out)
	}
	// The cost of the job, as the model reported it.
	if a.Tokens != 1234 {
		t.Fatalf("tokens of the naming call: %d", a.Tokens)
	}
	names := []string{}
	for _, g := range a.Groups {
		names = append(names, g.Name)
		if g.Why == "" {
			t.Fatalf("why: %+v", g)
		}
	}
	sort.Strings(names)
	if strings.Join(names, ",") != "Δεύτερη,Πρώτη,Τρίτη" {
		t.Fatalf("names %v", names)
	}
	body := fx.gem.calls[0].body
	if n := strings.Count(body, `"inline_data"`); n != 9 {
		t.Fatalf("3 images per group, got %d", n)
	}
	if !strings.Contains(body, "MEDIA_RESOLUTION_LOW") || !strings.Contains(body, "application/json") {
		t.Fatalf("low resolution, JSON answer: %.400s", body)
	}
	if !strings.Contains(body, "ελληνικά") {
		t.Fatalf("Greek app asks for Greek names: %.400s", body)
	}

	// Asked again: the names are kept, no new call, no cost.
	if _, a2, _ := fx.name(3, "el"); fx.gem.count() != 1 || a2.Groups[0].Name != a.Groups[0].Name || a2.Tokens != 0 {
		t.Fatalf("second naming call: %d calls, %d tokens", fx.gem.count(), a2.Tokens)
	}
	// GET shows the kept names.
	_, g := fx.get(3)
	for i := range g.Groups {
		if g.Groups[i].Name == "" {
			t.Fatalf("GET without the names: %+v", g.Groups)
		}
	}
	// One new image changes a group a little: it keeps its name, and naming calls nobody.
	var redName string
	for _, gr := range g.Groups {
		if fx.family[gr.Anchor] == "red" {
			redName = gr.Name
		}
	}
	newRed := fx.add("red", color.RGBA{250, 30, 30, 255})
	fx.e.settle(fx.emb)
	_, g = fx.get(3)
	if gr := groupOf(g, newRed); gr == nil || gr.Name != redName {
		t.Fatalf("red group keeps its name %q: %+v", redName, gr)
	}
	fx.name(3, "el")
	if fx.gem.count() != 1 {
		t.Fatalf("no new call for a kept name: %d", fx.gem.count())
	}
}

func TestConceptsNamingAsksInEnglishWhenTheAppIsEnglish(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	if code, _, out := fx.name(3, "en"); code != 200 {
		t.Fatalf("%d %s", code, out)
	}
	if !strings.Contains(fx.gem.calls[0].body, "English") {
		t.Fatalf("English names: %.400s", fx.gem.calls[0].body)
	}
}

func TestConceptsNamingOnceWhenAskedTwiceAtOnce(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			codes[i], _, _ = fx.name(3, "el")
		}(i)
	}
	wg.Wait()
	if codes[0] != 200 || codes[1] != 200 || fx.gem.count() != 1 {
		t.Fatalf("codes %v, calls %d", codes, fx.gem.count())
	}
}

func TestConceptsNamingRejectsABadAnswer(t *testing.T) {
	for _, reply := range []string{`not json`, `[{"group":1,"name":"","why":"x"}]`, `[{"group":9,"name":"Χ","why":"x"}]`,
		`[{"group":1,"name":"` + strings.Repeat("α", 61) + `","why":"x"}]`,
		`[{"group":1,"name":"Α","why":" "},{"group":2,"name":"Β","why":"β"},{"group":3,"name":"Γ","why":"γ"}]`} {
		fx := conceptsSetup(t, reply, 100)
		if code, _, out := fx.name(3, "el"); code != 502 {
			t.Fatalf("reply %q: want 502, got %d %s", reply, code, out)
		}
		_, a := fx.get(3)
		for _, g := range a.Groups {
			if g.Name != "" {
				t.Fatalf("reply %q stored a name: %+v", reply, g)
			}
		}
	}
}

func TestConceptsNamingFixesLatinLookalikeLetters(t *testing.T) {
	fx := conceptsSetup(t, `[{"group":1,"name":"Eνσωμάτωση στο τoπίο","why":"α"},{"group":2,"name":"Ξύλο","why":"β"},{"group":3,"name":"Νερό","why":"γ"}]`, 100)
	_, a, _ := fx.name(3, "el")
	found := false
	for _, g := range a.Groups {
		if g.Name == "Ενσωμάτωση στο τοπίο" {
			found = true
		}
		if strings.ContainsAny(g.Name, "Eo") {
			t.Fatalf("Latin letter left in %q", g.Name)
		}
	}
	if !found {
		t.Fatalf("names %+v", a.Groups)
	}
}

func TestConceptsNamingCountsAgainstTheDailyBudget(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 1)
	if code, _, _ := fx.name(3, "el"); code != 200 {
		t.Fatalf("first: %d", code)
	}
	// Names forgotten: the next naming needs the model again, and the budget is spent.
	recs, _ := fx.e.app.FindAllRecords("concept_names")
	for _, r := range recs {
		_ = fx.e.app.Delete(r)
	}
	if code, _, out := fx.name(3, "el"); code != 429 {
		t.Fatalf("budget spent: %d %s", code, out)
	}
}

func TestConceptsNamingWithoutAIGivesTheGroupsUnnamed(t *testing.T) {
	fe := newFakeEmbed(t)
	e, emb := embedEnv(t, fe, mb.EmbedConfig{})
	u, tok := e.user("alice@x.gr")
	e.setEmbed(u.Id, true)
	p := e.record("projects", map[string]any{"user_id": u.Id, "name": "Σπίτι"}).Id
	for i := 0; i < 8; i++ {
		e.uploadImage(tok, map[string]string{"user_id": u.Id, "project_id": p}, solid(16, 16, color.RGBA{uint8(i * 30), 100, 50, 255}))
	}
	e.settle(emb)
	code, out := e.serve(newRequest("POST", "/api/mb/concepts/name?project="+p+"&k=2", tok, "el"))
	var a conceptsAnswer
	_ = json.Unmarshal([]byte(out), &a)
	if code != 200 || a.AI || len(a.Groups) != 2 || a.Groups[0].Name != "" {
		t.Fatalf("no AI configured: %d %s", code, out)
	}
}

// A crop changes the view the vector must come from. Until the new vector is stored, the image is
// grouped by its old one and listed as pending, so the map knows to ask again.
func TestConceptsListImagesWaitingForANewVector(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	var id string
	for k := range fx.family {
		id = k
		break
	}
	if _, a := fx.get(3); len(a.Pending) != 0 {
		t.Fatalf("pending before any crop: %v", a.Pending)
	}
	// The crop lands without the hooks, so no new vector is made yet.
	rec, err := fx.e.app.FindRecordById("inspirations", id)
	if err != nil {
		t.Fatal(err)
	}
	rec.Set("crop", `{"x":0,"y":0,"w":0.5,"h":1}`)
	if err := fx.e.app.UnsafeWithoutHooks().Save(rec); err != nil {
		t.Fatal(err)
	}
	_, a := fx.get(3)
	if len(a.Pending) != 1 || a.Pending[0] != id || groupOf(a, id) == nil {
		t.Fatalf("want %s pending and still grouped, got pending %v", id, a.Pending)
	}
	// The same crop through the API makes the new vector; then nothing waits.
	if code, out := fx.e.json("PATCH", "/api/collections/inspirations/records/"+id, fx.tok, map[string]any{"crop": map[string]float64{"x": 0, "y": 0, "w": 0.5, "h": 0.99}}); code != 200 {
		t.Fatalf("crop: %d %s", code, out)
	}
	fx.e.settle(fx.emb)
	if _, a := fx.get(3); len(a.Pending) != 0 {
		t.Fatalf("pending after the new vector: %v", a.Pending)
	}
}

// «Δεν ταιριάζει»: the owner says an image does not belong to its group. It is kept with itself
// (group_with = its own id): it stays a member of the nearest group, marked weak (the map shows it
// under «Για έλεγχο»), last, and it no longer shapes the group (not its anchor, not its centre).
func TestConceptsNotFitIsWeakAndShapesNothing(t *testing.T) {
	fx := conceptsSetup(t, threeNames, 100)
	_, before := fx.get(3)
	var redGroup *conceptGroup
	for gi := range before.Groups {
		if fx.family[before.Groups[gi].Anchor] == "red" {
			redGroup = &before.Groups[gi]
		}
	}
	anchor := redGroup.Anchor
	if code, out := fx.e.json("PATCH", "/api/collections/inspirations/records/"+anchor, fx.tok, map[string]any{"group_with": anchor}); code != 200 {
		t.Fatalf("not fit (pin to itself): %d %s", code, out)
	}
	if code, a := fx.get(3); code != 200 || fx.gem.count() != 0 {
		t.Fatalf("GET: %d, model calls %d", code, fx.gem.count())
	} else {
		g := groupOf(a, anchor)
		if g == nil {
			t.Fatalf("the image is still in a group: %+v", a.Groups)
		}
		if g.Anchor == anchor {
			t.Fatalf("an image marked as not fitting is not the anchor: %+v", g)
		}
		last := g.Members[len(g.Members)-1]
		if last.ID != anchor || !last.Weak || last.Pinned {
			t.Fatalf("marked image: weak, not pinned, last: %+v", g.Members)
		}
		for _, m := range g.Members[:len(g.Members)-1] {
			if m.Weak {
				t.Fatalf("the other reds stay strong: %+v", g.Members)
			}
		}
	}
	// Naming sends no thumbnail of a weak image while the group has strong ones.
	_, named, out := fx.name(3, "el")
	if fx.gem.count() != 1 || len(named.Groups) != 3 {
		t.Fatalf("naming: %d calls %s", fx.gem.count(), out)
	}
	if n := strings.Count(fx.gem.calls[0].body, `"inline_data"`); n != 9 {
		t.Fatalf("3 strong images per group, got %d", n)
	}
	// Cleared: it is a normal member again.
	if code, _ := fx.e.json("PATCH", "/api/collections/inspirations/records/"+anchor, fx.tok, map[string]any{"group_with": ""}); code != 200 {
		t.Fatal("clear")
	}
	_, a := fx.get(3)
	for _, m := range groupOf(a, anchor).Members {
		if m.ID == anchor && m.Weak {
			t.Fatalf("cleared image is weak: %+v", m)
		}
	}
}
