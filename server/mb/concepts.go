package mb

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand/v2"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	validation "github.com/go-ozzo/ozzo-validation/v4"
	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
)

// Concept groups: the images of a project grouped by how they look (their vectors). The library
// shares one style, so the vectors are centred first (the mean is removed), then clustered with
// k-means. GET computes the groups from the stored vectors (no model call). POST /name names the
// groups that have no name yet with one model call and keeps the names; its answer carries the
// tokens of that call. An image pinned to itself («Δεν ταιριάζει») stays in its group as a weak member.

const (
	conceptMinImages = 6
	conceptDefaultK  = 6
	conceptMaxK      = 12
	conceptWeakFit   = 0.35 // a member that fits its group less than this is marked weak
	conceptRestarts  = 20
	conceptIters     = 50
	conceptPinHops   = 5
	conceptNameJac   = 0.6 // overlap a stored name needs to belong to a group
	conceptNameMax   = 60
	conceptWhyMax    = 240
	conceptThumbs    = 3 // images per group sent for naming
)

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
	// Images grouped by a vector of an older view (the crop changed); a new vector is on its way.
	Pending []string `json:"pending"`
	// Tokens the model reported for the naming call of this answer; 0 when no call was made.
	Tokens int `json:"tokens,omitempty"`
}

func bindConcepts(app core.App) {
	// group_with is empty, the id of another image of the same user, or the image's own id.
	app.OnRecordValidate("inspirations").BindFunc(func(e *core.RecordEvent) error {
		gw := e.Record.GetString("group_with")
		// Its own id means «Δεν ταιριάζει»: the image does not fit its group.
		if gw != "" && gw != e.Record.Original().GetString("group_with") && gw != e.Record.Id {
			t, err := e.App.FindRecordById("inspirations", gw)
			if err != nil || t.GetString("user_id") != e.Record.GetString("user_id") {
				return validation.Errors{"group_with": validation.NewError("invalid_group_with", "group_with must be empty, its own id, or the id of another of your images.")}
			}
		}
		return e.Next()
	})
}

func bindConceptsRoutes(g *router.RouterGroup[*core.RequestEvent]) {
	g.GET("/concepts", handleConcepts)
	g.POST("/concepts/name", handleConceptsName)
}

func conceptsAI(e *core.RequestEvent) *Labeler {
	v, _ := labelers.Load(e.App)
	l, _ := v.(*Labeler)
	if l == nil || !(e.Auth.GetBool("ai_enabled") || e.Auth.GetBool("embed_enabled")) {
		return nil
	}
	return l
}

func conceptsK(e *core.RequestEvent) int {
	if n, err := strconv.Atoi(e.Request.URL.Query().Get("k")); err == nil {
		return n
	}
	return conceptDefaultK
}

func handleConcepts(e *core.RequestEvent) error {
	project, ok, err := ownedProject(e)
	if !ok {
		return err
	}
	a, err := computeConcepts(e.App, e.Auth, project, conceptsK(e), conceptsAI(e) != nil)
	if err != nil {
		return e.InternalServerError("", err)
	}
	return e.JSON(http.StatusOK, a)
}

// ---- grouping ----

// computeConcepts groups the user's images of the project ("" = all) and reads the stored names.
func computeConcepts(app core.App, user *core.Record, project string, k int, ai bool) (*conceptsAnswer, error) {
	a := &conceptsAnswer{AI: ai, Groups: []conceptGroup{}, Unplaced: []string{}, Pending: []string{}}
	emb := embedderOf(app)
	if emb == nil || !user.GetBool("embed_enabled") {
		return a, nil
	}
	a.Enabled = true
	var rows []struct {
		Id        string `db:"id"`
		Project   string `db:"project"`
		GroupWith string `db:"group_with"`
		Crop      string `db:"crop"`
	}
	err := app.DB().NewQuery(`SELECT id, COALESCE(project_id, '') AS project, COALESCE(group_with, '') AS group_with,
		COALESCE(crop, '') AS crop FROM inspirations WHERE user_id = {:u} AND image != '' ORDER BY id`).Bind(dbx.Params{"u": user.Id}).All(&rows)
	if err != nil {
		return nil, err
	}
	// The vectors are read after the rows, and each vector carries the view it was made from: a
	// vector of an older crop is pending even while the cached index lags behind the database.
	ix, err := userIdx(app, user.Id)
	if err != nil {
		return nil, err
	}
	var ids []string
	var vecs [][]float32
	pin := map[string]string{}
	dim := emb.cfg.Dim
	ix.mu.RLock()
	for _, r := range rows {
		if project != "" && r.Project != project {
			continue
		}
		var v []float32
		basis := ""
		if i, found := ix.byID[r.Id]; found {
			raw := ix.vecAtLocked(i)
			if len(raw) == dim {
				v = append([]float32(nil), raw...)
			}
			basis = ix.entries[i].basis
		}
		if len(v) == 0 || len(v) != dim {
			a.Unplaced = append(a.Unplaced, r.Id)
			continue
		}
		if basis != basisOfCrop(r.Crop) {
			a.Pending = append(a.Pending, r.Id)
		}
		ids = append(ids, r.Id)
		vecs = append(vecs, v)
		if r.GroupWith != "" {
			pin[r.Id] = r.GroupWith
		}
	}
	ix.mu.RUnlock()
	n := len(ids)
	if n < conceptMinImages {
		return a, nil
	}
	k = max(2, min(k, min(conceptMaxK, n/2)))
	a.K = k

	z := centred(vecs)
	assign := kmeans(z, k)
	pos := make(map[string]int, n)
	for i, id := range ids {
		pos[id] = i
	}

	// Pins: an image goes to the group of the image it is pinned to.
	pinned := make([]bool, n)
	group := append([]int(nil), assign...)
	for i, id := range ids {
		final, seen := id, map[string]bool{id: true}
		for h := 0; h < conceptPinHops; h++ {
			nxt := pin[final]
			if _, in := pos[nxt]; nxt == "" || !in {
				break
			}
			if seen[nxt] { // a cycle: all its images follow its smallest id
				final = nxt
				for c := pin[nxt]; c != nxt; c = pin[c] {
					final = min(final, c)
				}
				break
			}
			seen[nxt] = true
			final = nxt
		}
		if final != id {
			pinned[i] = true
			group[i] = assign[pos[final]]
		}
	}

	byGroup := make([][]int, k)
	for i, g := range group {
		byGroup[g] = append(byGroup[g], i)
	}
	for _, mem := range byGroup {
		if len(mem) == 0 {
			continue
		}
		base := mem[:0:0]
		for _, i := range mem {
			if !pinned[i] && pin[ids[i]] != ids[i] {
				base = append(base, i)
			}
		}
		if len(base) == 0 {
			base = mem
		}
		c := make([]float64, dim)
		for _, i := range base {
			for j, x := range z[i] {
				c[j] += x
			}
		}
		unit(c)
		g := conceptGroup{Members: make([]conceptMember, 0, len(mem))}
		best := math.Inf(-1)
		for _, i := range mem {
			fit := dot(z[i], c)
			out := pin[ids[i]] == ids[i] // «Δεν ταιριάζει»
			g.Members = append(g.Members, conceptMember{ID: ids[i], Fit: fit, Pinned: pinned[i], Weak: out || (!pinned[i] && fit < conceptWeakFit)})
			isCore := false
			for _, ci := range base {
				if ci == i {
					isCore = true
					break
				}
			}
			if isCore && (fit > best || (fit == best && ids[i] < g.Anchor)) {
				best, g.Anchor = fit, ids[i]
			}
		}
		sort.Slice(g.Members, func(x, y int) bool {
			if g.Members[x].Weak != g.Members[y].Weak {
				return !g.Members[x].Weak
			}
			if g.Members[x].Fit != g.Members[y].Fit {
				return g.Members[x].Fit > g.Members[y].Fit
			}
			return g.Members[x].ID < g.Members[y].ID
		})
		g.Key = g.Anchor
		a.Groups = append(a.Groups, g)
	}
	sort.Slice(a.Groups, func(x, y int) bool {
		if len(a.Groups[x].Members) != len(a.Groups[y].Members) {
			return len(a.Groups[x].Members) > len(a.Groups[y].Members)
		}
		return a.Groups[x].Key < a.Groups[y].Key
	})
	if err := applyStoredNames(app, user.Id, project, a.Groups); err != nil {
		return nil, err
	}
	return a, nil
}

func dot(a, b []float64) float64 {
	var s float64
	for i, x := range a {
		s += x * b[i]
	}
	return s
}

// unit scales v to length 1 (a zero vector stays zero).
func unit(v []float64) {
	n := math.Sqrt(dot(v, v))
	if n == 0 {
		return
	}
	for i := range v {
		v[i] /= n
	}
}

// centred returns the unit vectors with their mean removed, and unit again.
func centred(vecs [][]float32) [][]float64 {
	dim := len(vecs[0])
	x := make([][]float64, len(vecs))
	mean := make([]float64, dim)
	for i, v := range vecs {
		x[i] = make([]float64, dim)
		for j, f := range v {
			x[i][j] = float64(f)
		}
		unit(x[i])
		for j, f := range x[i] {
			mean[j] += f / float64(len(vecs))
		}
	}
	for i := range x {
		for j := range mean {
			x[i][j] -= mean[j]
		}
		unit(x[i])
	}
	return x
}

// kmeans clusters unit vectors by cosine similarity. The seed is fixed, so the same data gives the
// same answer; it keeps the best of conceptRestarts runs.
func kmeans(z [][]float64, k int) []int {
	n := len(z)
	rng := rand.New(rand.NewPCG(20261209, 7))
	var best []int
	bestScore := math.Inf(-1)
	for r := 0; r < conceptRestarts; r++ {
		cent := seedPlusPlus(z, k, rng)
		assign := make([]int, n)
		for i := range assign {
			assign[i] = -1
		}
		for it := 0; it < conceptIters; it++ {
			prev := append([]int(nil), assign...)
			for i := range z {
				bc, bs := 0, math.Inf(-1)
				for c := range cent {
					if s := dot(z[i], cent[c]); s > bs {
						bc, bs = c, s
					}
				}
				assign[i] = bc
			}
			counts := make([]int, k)
			for _, c := range assign {
				counts[c]++
			}
			for c := 0; c < k; c++ { // an empty cluster takes the worst-fitting image of a bigger one
				if counts[c] > 0 {
					continue
				}
				wi, ws := -1, math.Inf(1)
				for i := range z {
					if counts[assign[i]] > 1 {
						if s := dot(z[i], cent[assign[i]]); s < ws {
							wi, ws = i, s
						}
					}
				}
				if wi >= 0 {
					counts[assign[wi]]--
					assign[wi], counts[c] = c, 1
				}
			}
			sums := make([][]float64, k)
			for c := range sums {
				sums[c] = make([]float64, len(z[0]))
			}
			for i, c := range assign {
				for j, x := range z[i] {
					sums[c][j] += x
				}
			}
			for c := range sums {
				if dot(sums[c], sums[c]) > 0 {
					unit(sums[c])
					cent[c] = sums[c]
				}
			}
			if slices.Equal(prev, assign) { // compared after the repair: identical images converge too
				break
			}
		}
		var score float64
		for i, c := range assign {
			score += dot(z[i], cent[c])
		}
		if score > bestScore {
			bestScore, best = score, assign
		}
	}
	return best
}

// seedPlusPlus picks k starting centres: the first at random, each next one with a chance that grows
// with its squared cosine distance to the nearest centre already chosen.
func seedPlusPlus(z [][]float64, k int, rng *rand.Rand) [][]float64 {
	n := len(z)
	chosen := []int{rng.IntN(n)}
	d2 := make([]float64, n)
	for len(chosen) < k {
		var total float64
		last := z[chosen[len(chosen)-1]]
		for i := range z {
			d := math.Max(0, 1-dot(z[i], last))
			d *= d
			if len(chosen) == 1 || d < d2[i] {
				d2[i] = d
			}
			total += d2[i]
		}
		pick := -1
		if total > 1e-12 {
			r := rng.Float64() * total
			for i, d := range d2 {
				if r -= d; r <= 0 && d > 0 {
					pick = i
					break
				}
			}
		}
		if pick < 0 { // all the same, or rounding: the first image not chosen yet
			for i := range z {
				if !slices.Contains(chosen, i) {
					pick = i
					break
				}
			}
		}
		chosen = append(chosen, pick)
	}
	cent := make([][]float64, k)
	for c, i := range chosen {
		cent[c] = append([]float64(nil), z[i]...)
	}
	return cent
}

// ---- names ----

type storedName struct {
	members map[string]bool
	name    string
	why     string
}

func jaccard(a, b map[string]bool) float64 {
	inter := 0
	for k := range a {
		if b[k] {
			inter++
		}
	}
	union := len(a) + len(b) - inter
	if union == 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

// applyStoredNames gives each group the name of the stored row that overlaps it most.
func applyStoredNames(app core.App, uid, project string, groups []conceptGroup) error {
	rows, err := app.FindRecordsByFilter("concept_names", "user_id = {:u} && project = {:p}", "id", 0, 0, dbx.Params{"u": uid, "p": project})
	if err != nil {
		return err
	}
	stored := make([]storedName, 0, len(rows))
	for _, r := range rows {
		var ids []string
		if err := r.UnmarshalJSONField("members", &ids); err != nil {
			continue
		}
		set := make(map[string]bool, len(ids))
		for _, id := range ids {
			set[id] = true
		}
		stored = append(stored, storedName{set, r.GetString("name"), r.GetString("why")})
	}
	for gi := range groups {
		set := make(map[string]bool, len(groups[gi].Members))
		for _, m := range groups[gi].Members {
			set[m.ID] = true
		}
		bestJ, bi := 0.0, -1
		for si, s := range stored {
			if j := jaccard(set, s.members); j >= conceptNameJac && j > bestJ {
				bestJ, bi = j, si
			}
		}
		if bi >= 0 {
			groups[gi].Name, groups[gi].Why = stored[bi].name, stored[bi].why
		}
	}
	return nil
}

var conceptNaming sync.Map // user id -> *sync.Mutex: one naming call per user at a time

var errConceptAnswer = errors.New("model answer unusable")

func handleConceptsName(e *core.RequestEvent) error {
	project, ok, err := ownedProject(e)
	if !ok {
		return err
	}
	l := conceptsAI(e)
	k := conceptsK(e)
	if l == nil {
		a, err := computeConcepts(e.App, e.Auth, project, k, false)
		if err != nil {
			return e.InternalServerError("", err)
		}
		return e.JSON(http.StatusOK, a)
	}
	mu, _ := conceptNaming.LoadOrStore(e.Auth.Id, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()
	// The consent may have changed while this request waited for the one before it.
	user, err := e.App.FindRecordById("users", e.Auth.Id)
	if err != nil {
		return e.InternalServerError("", err)
	}
	if !(user.GetBool("ai_enabled") || user.GetBool("embed_enabled")) {
		return e.Error(http.StatusForbidden, "AI is off", nil)
	}

	a, err := computeConcepts(e.App, user, project, k, true)
	if err != nil {
		return e.InternalServerError("", err)
	}
	var todo []int // indexes of the groups without a name
	for gi := range a.Groups {
		if a.Groups[gi].Name == "" {
			todo = append(todo, gi)
		}
	}
	if len(todo) == 0 {
		return e.JSON(http.StatusOK, a)
	}

	// Per group up to conceptThumbs thumbnails, best fit first. A group with no readable image stays unnamed.
	var parts []any
	var named []int
	sent := 0 // thumbnails sent
	for _, gi := range todo {
		var imgs []any
		for _, m := range a.Groups[gi].Members {
			if len(imgs) == conceptThumbs {
				break
			}
			r, err := e.App.FindRecordById("inspirations", m.ID)
			if err != nil {
				continue
			}
			img, err := thumbImage(e.App, r, e.Request.Context().Done())
			if err != nil {
				continue
			}
			if img, err = viewOf(img, r); err != nil {
				continue
			}
			imgs = append(imgs, map[string]any{"inline_data": map[string]any{"mime_type": img.mime, "data": img.b64}})
		}
		if len(imgs) == 0 {
			continue
		}
		named = append(named, gi)
		sent += len(imgs)
		parts = append(parts, map[string]any{"text": fmt.Sprintf("Group %d:", len(named))})
		parts = append(parts, imgs...)
	}
	if len(named) == 0 {
		return e.JSON(http.StatusOK, a)
	}
	var used []string
	for _, g := range a.Groups {
		if g.Name != "" {
			used = append(used, g.Name)
		}
	}
	parts = append([]any{map[string]any{"text": conceptsPrompt(e.Request, len(named), used)}}, parts...)

	// Reading the thumbnails takes a while: ask for the consent again just before the upload.
	if user, err = e.App.FindRecordById("users", e.Auth.Id); err != nil || !(user.GetBool("ai_enabled") || user.GetBool("embed_enabled")) {
		return e.Error(http.StatusForbidden, "AI is off", nil)
	}
	if !l.take(e.Auth.Id) {
		return e.Error(http.StatusTooManyRequests, "daily limit reached", nil)
	}
	text, tokens, err := l.generateConceptNames(parts)
	if err != nil {
		e.App.Logger().Warn("concept naming failed", "error", err.Error())
		return e.Error(http.StatusBadGateway, "model failed", nil)
	}
	e.App.Logger().Info("concept naming", "tokens", tokens, "groups", len(named), "images", sent)
	names, err := parseConceptNames(text, len(named))
	if err != nil {
		e.App.Logger().Warn("concept naming rejected", "error", err.Error())
		return e.Error(http.StatusBadGateway, "model answer unusable", nil)
	}
	coll, err := e.App.FindCachedCollectionByNameOrId("concept_names")
	if err != nil {
		return e.InternalServerError("", err)
	}
	err = e.App.RunInTransaction(func(tx core.App) error {
		for i, gi := range named {
			g := &a.Groups[gi]
			g.Name, g.Why = names[i].Name, names[i].Why
			ids := make([]string, len(g.Members))
			for j, m := range g.Members {
				ids[j] = m.ID
			}
			sort.Strings(ids)
			rec := core.NewRecord(coll)
			rec.Set("user_id", e.Auth.Id)
			rec.Set("project", project)
			rec.Set("members", ids)
			rec.Set("name", g.Name)
			rec.Set("why", g.Why)
			if err := tx.Save(rec); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return e.InternalServerError("", err)
	}
	a.Tokens = tokens
	return e.JSON(http.StatusOK, a)
}

func conceptsPrompt(r *http.Request, n int, used []string) string {
	if isEnglish(r) {
		s := fmt.Sprintf("You help an architect read a moodboard library. Below are %d groups of images from it, each after its label \"Group N:\". "+
			"The whole library already shares one style, so do not name a group by that shared style. "+
			"For each group give a name of 2 to 4 words for what sets the group apart from the others: material, light, form, "+
			"relation to the landscape, scale, use. Also give one short sentence (\"why\") that says what the images of the group have in common. "+
			"Write the names and the sentences in English.\n", n)
		if len(used) > 0 {
			s += "Names already used, choose different ones: " + strings.Join(used, "; ") + ".\n"
		}
		return s + `Answer as a JSON array with one item for each group: [{"group":1,"name":"...","why":"..."}].`
	}
	s := fmt.Sprintf("Βοηθάς έναν αρχιτέκτονα να διαβάσει μια βιβλιοθήκη moodboard. Παρακάτω είναι %d ομάδες εικόνων της, η καθεμία μετά την ετικέτα «Group N:». "+
		"Όλη η βιβλιοθήκη έχει ήδη ένα κοινό ύφος, γι' αυτό μην ονομάσεις μια ομάδα από αυτό το κοινό ύφος. "+
		"Για κάθε ομάδα δώσε όνομα 2 έως 4 λέξεων για ό,τι τη ξεχωρίζει από τις άλλες: υλικό, φως, μορφή, "+
		"σχέση με το τοπίο, κλίμακα, χρήση. Δώσε και μία σύντομη πρόταση («why») που λέει τι κοινό έχουν οι εικόνες της ομάδας. "+
		"Γράψε τα ονόματα και τις προτάσεις στα ελληνικά.\n", n)
	if len(used) > 0 {
		s += "Ονόματα που χρησιμοποιούνται ήδη, διάλεξε διαφορετικά: " + strings.Join(used, "; ") + ".\n"
	}
	return s + `Απάντησε με JSON array με ένα στοιχείο για κάθε ομάδα: [{"group":1,"name":"...","why":"..."}].`
}

// generateConceptNames sends one user turn and returns the text of the answer and the tokens the
// model reports for the call.
func (l *Labeler) generateConceptNames(parts []any) (string, int, error) {
	body, _ := json.Marshal(map[string]any{
		"contents": []any{map[string]any{"parts": parts}},
		"generationConfig": map[string]any{
			"responseMimeType": "application/json",
			"mediaResolution":  "MEDIA_RESOLUTION_LOW",
			"thinkingConfig":   map[string]any{"thinkingLevel": "low"},
			"temperature":      0.3,
		},
	})
	url := strings.TrimRight(l.cfg.BaseURL, "/") + "/v1beta/models/" + l.cfg.Model + ":generateContent"
	out, err := geminiPostRetry(l.client, l.cfg.Key, url, body, l.cfg.RetryDelay)
	if err != nil {
		return "", 0, err
	}
	var resp struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		UsageMetadata struct {
			TotalTokenCount int `json:"totalTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(out, &resp); err != nil || len(resp.Candidates) == 0 || len(resp.Candidates[0].Content.Parts) == 0 {
		return "", 0, errors.New("no candidate in the answer")
	}
	return resp.Candidates[0].Content.Parts[0].Text, resp.UsageMetadata.TotalTokenCount, nil
}

type conceptName struct{ Name, Why string }

// parseConceptNames checks the answer: a JSON array that names every group 1..n exactly once, with
// bounded text. It returns the names in group order.
func parseConceptNames(text string, n int) ([]conceptName, error) {
	var in []struct {
		Group *int   `json:"group"`
		Name  string `json:"name"`
		Why   string `json:"why"`
	}
	if err := json.Unmarshal([]byte(text), &in); err != nil {
		return nil, errConceptAnswer
	}
	if len(in) != n {
		return nil, fmt.Errorf("%w: %d items for %d groups", errConceptAnswer, len(in), n)
	}
	out := make([]conceptName, n)
	seen := make([]bool, n)
	for _, it := range in {
		if it.Group == nil || *it.Group < 1 || *it.Group > n || seen[*it.Group-1] {
			return nil, fmt.Errorf("%w: bad group number", errConceptAnswer)
		}
		name, why := strings.TrimSpace(it.Name), strings.TrimSpace(it.Why)
		if c := utf8.RuneCountInString(name); c < 1 || c > conceptNameMax || utf8.RuneCountInString(why) > conceptWhyMax || why == "" {
			return nil, fmt.Errorf("%w: text size", errConceptAnswer)
		}
		seen[*it.Group-1] = true
		out[*it.Group-1] = conceptName{greekLookalikes(name), why}
	}
	return out, nil
}

var latinToGreek = map[rune]rune{
	'A': 'Α', 'a': 'α', 'B': 'Β', 'E': 'Ε', 'e': 'ε', 'H': 'Η', 'I': 'Ι', 'i': 'ι', 'K': 'Κ', 'k': 'κ',
	'M': 'Μ', 'N': 'Ν', 'O': 'Ο', 'o': 'ο', 'P': 'Ρ', 'p': 'ρ', 'T': 'Τ', 't': 'τ', 'X': 'Χ', 'x': 'χ',
	'Y': 'Υ', 'y': 'γ', 'Z': 'Ζ', 'v': 'ν', 'u': 'υ',
}

// greekLookalikes turns Latin letters that look like Greek ones into the Greek letters, in a name
// that has Greek letters (the model mixes them up).
func greekLookalikes(s string) string {
	has := false
	for _, r := range s {
		if unicode.Is(unicode.Greek, r) {
			has = true
			break
		}
	}
	if !has {
		return s
	}
	return strings.Map(func(r rune) rune {
		if g, ok := latinToGreek[r]; ok {
			return g
		}
		return r
	}, s)
}
