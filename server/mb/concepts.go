package mb

import (
	"context"
	"crypto/sha256"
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

// conceptsCache caches the base clustering result (before stored names) so GET /concepts and
// POST /concepts/name avoid re-running k-means when the user's vectors, pins and crops haven't changed.
type conceptsCacheKey struct {
	uid     string
	project string
	k       int
	idxGen  uint64
	dim     int
	hash    [32]byte
}

type conceptsCacheEntry struct {
	key      conceptsCacheKey
	ans      conceptsAnswer
	lastUsed uint64
}

const conceptsCacheMax = 16

var conceptsCache = struct {
	sync.Mutex
	clock uint64
	items []conceptsCacheEntry
}{}

func getConceptsCached(key conceptsCacheKey) (conceptsAnswer, bool) {
	conceptsCache.Lock()
	defer conceptsCache.Unlock()
	for i := range conceptsCache.items {
		if conceptsCache.items[i].key == key {
			conceptsCache.clock++
			conceptsCache.items[i].lastUsed = conceptsCache.clock
			e := &conceptsCache.items[i]
			out := e.ans
			out.Groups = make([]conceptGroup, len(e.ans.Groups))
			copy(out.Groups, e.ans.Groups)
			return out, true
		}
	}
	return conceptsAnswer{}, false
}

func putConceptsCached(key conceptsCacheKey, ans conceptsAnswer) {
	cp := ans
	cp.Groups = make([]conceptGroup, len(ans.Groups))
	copy(cp.Groups, ans.Groups)
	for i := range cp.Groups {
		cp.Groups[i].Name = ""
		cp.Groups[i].Why = ""
	}
	cp.AI = false
	cp.Tokens = 0

	conceptsCache.Lock()
	defer conceptsCache.Unlock()
	conceptsCache.clock++
	for i := range conceptsCache.items {
		if conceptsCache.items[i].key == key {
			conceptsCache.items[i].ans = cp
			conceptsCache.items[i].lastUsed = conceptsCache.clock
			return
		}
	}
	ent := conceptsCacheEntry{key: key, ans: cp, lastUsed: conceptsCache.clock}
	if len(conceptsCache.items) < conceptsCacheMax {
		conceptsCache.items = append(conceptsCache.items, ent)
		return
	}
	oldest := 0
	for i := 1; i < len(conceptsCache.items); i++ {
		if conceptsCache.items[i].lastUsed < conceptsCache.items[oldest].lastUsed {
			oldest = i
		}
	}
	conceptsCache.items[oldest] = ent
}

func indexGenOf(uid string) uint64 {
	idxCache.RLock()
	g := idxCache.gen[uid]
	idxCache.RUnlock()
	return g
}

// computeConcepts groups the user's images of the project ("" = all) and reads the stored names.
func computeConcepts(app core.App, user *core.Record, project string, k int, ai bool) (*conceptsAnswer, error) {
	a := &conceptsAnswer{AI: ai, Groups: []conceptGroup{}, Unplaced: []string{}, Pending: []string{}}
	emb := embedderOf(app)
	if emb == nil || !user.GetBool("embed_enabled") {
		return a, nil
	}
	a.Enabled = true
	genBefore := indexGenOf(user.Id)
	var rows []struct {
		Id        string `db:"id"`
		GroupWith string `db:"group_with"`
		Crop      string `db:"crop"`
	}
	var q *dbx.Query
	if project != "" {
		q = app.DB().NewQuery(`SELECT id, COALESCE(group_with, '') AS group_with,
			COALESCE(crop, '') AS crop FROM inspirations WHERE user_id = {:u} AND project_id = {:p} AND image != '' ORDER BY id`).
			Bind(dbx.Params{"u": user.Id, "p": project})
	} else {
		q = app.DB().NewQuery(`SELECT id, COALESCE(group_with, '') AS group_with,
			COALESCE(crop, '') AS crop FROM inspirations WHERE user_id = {:u} AND image != '' ORDER BY id`).
			Bind(dbx.Params{"u": user.Id})
	}
	if err := q.All(&rows); err != nil {
		return nil, err
	}
	h := sha256.New()
	for _, r := range rows {
		h.Write([]byte(r.Id))
		h.Write([]byte{0})
		h.Write([]byte(r.GroupWith))
		h.Write([]byte{0})
		h.Write([]byte(r.Crop))
		h.Write([]byte{1})
	}
	var sum [32]byte
	h.Sum(sum[:0])
	ck := conceptsCacheKey{
		uid:     user.Id,
		project: project,
		k:       k,
		idxGen:  genBefore,
		dim:     emb.cfg.Dim,
		hash:    sum,
	}
	if cached, ok := getConceptsCached(ck); ok && indexGenOf(user.Id) == genBefore {
		cached.AI = ai
		if cached.K > 0 {
			if err := applyStoredNames(app, user.Id, project, cached.Groups); err != nil {
				return nil, err
			}
		}
		return &cached, nil
	}

	// The vectors are read after the rows, and each vector carries the view it was made from: a
	// vector of an older crop is pending even while the cached index lags behind the database.
	ix, err := userIdx(app, user.Id)
	if err != nil {
		return nil, err
	}

	var ids []string
	dim := emb.cfg.Dim
	vecSlab := make([]float32, 0, len(rows)*dim)
	pin := map[string]string{}
	ix.mu.RLock()
	for _, r := range rows {
		var raw []float32
		basis := ""
		if i, found := ix.byID[r.Id]; found {
			v := ix.vecAtLocked(i)
			if len(v) == dim {
				raw = v
			}
			basis = ix.entries[i].basis
		}
		if len(raw) != dim {
			a.Unplaced = append(a.Unplaced, r.Id)
			continue
		}
		if basis != basisOfCrop(r.Crop) {
			a.Pending = append(a.Pending, r.Id)
		}
		ids = append(ids, r.Id)
		vecSlab = append(vecSlab, raw...)
		if r.GroupWith != "" {
			pin[r.Id] = r.GroupWith
		}
	}
	ix.mu.RUnlock()
	n := len(ids)
	if n < conceptMinImages {
		if indexGenOf(user.Id) == genBefore {
			putConceptsCached(ck, *a)
		}
		return a, nil
	}
	k = max(2, min(k, min(conceptMaxK, n/2)))
	a.K = k

	z := centredSlab(vecSlab, n, dim)
	assign := kmeansSlab(z, n, dim, k)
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
	cBuf := make([]float32, dim)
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
		clear(cBuf)
		for _, i := range base {
			zi := z[i*dim : (i+1)*dim]
			for j, x := range zi {
				cBuf[j] += x
			}
		}
		unit32(cBuf)
		g := conceptGroup{Members: make([]conceptMember, 0, len(mem))}
		best := float64(math.Inf(-1))
		for _, i := range mem {
			fit := float64(dotProduct(z[i*dim:(i+1)*dim], cBuf))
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
	if indexGenOf(user.Id) == genBefore {
		putConceptsCached(ck, *a)
	}
	if err := applyStoredNames(app, user.Id, project, a.Groups); err != nil {
		return nil, err
	}
	return a, nil
}

// unit32 scales v to length 1 in-place (a zero vector stays zero).
func unit32(v []float32) {
	n := math.Sqrt(float64(dotProduct(v, v)))
	if n == 0 {
		return
	}
	inv := float32(1 / n)
	for i := range v {
		v[i] *= inv
	}
}

// centredSlab returns unit vectors (in a contiguous n*dim float32 slab) with their mean removed,
// and unit-normalized again.
func centredSlab(vecs []float32, n, dim int) []float32 {
	x := make([]float32, n*dim)
	copy(x, vecs)
	mean := make([]float64, dim)
	invN := 1 / float64(n)
	for i := 0; i < n; i++ {
		row := x[i*dim : (i+1)*dim]
		unit32(row)
		for j, f := range row {
			mean[j] += float64(f) * invN
		}
	}
	mean32 := make([]float32, dim)
	for j, f := range mean {
		mean32[j] = float32(f)
	}
	for i := 0; i < n; i++ {
		row := x[i*dim : (i+1)*dim]
		for j := 0; j < dim; j++ {
			row[j] -= mean32[j]
		}
		unit32(row)
	}
	return x
}

// kmeansSlab clusters n unit vectors (contiguous n*dim float32 slab) by cosine similarity. The seed
// is fixed, so the same data gives the same answer; it keeps the best of conceptRestarts runs.
// All scratch buffers are allocated once outside the restart/iteration loops.
func kmeansSlab(z []float32, n, dim, k int) []int {
	rng := rand.New(rand.NewPCG(20261209, 7))
	best := make([]int, n)
	bestScore := math.Inf(-1)

	cent := make([]float32, k*dim)
	sums := make([]float32, k*dim)
	assign := make([]int, n)
	prev := make([]int, n)
	counts := make([]int, k)
	chosen := make([]int, 0, k)
	d2 := make([]float64, n)

	for r := 0; r < conceptRestarts; r++ {
		seedPlusPlusSlab(z, n, dim, k, rng, cent, chosen, d2)
		for i := range assign {
			assign[i] = -1
		}
		for it := 0; it < conceptIters; it++ {
			copy(prev, assign)
			for i := 0; i < n; i++ {
				zi := z[i*dim : (i+1)*dim]
				bc, bs := 0, float32(math.Inf(-1))
				for c := 0; c < k; c++ {
					if s := dotProduct(zi, cent[c*dim:(c+1)*dim]); s > bs {
						bc, bs = c, s
					}
				}
				assign[i] = bc
			}
			clear(counts)
			for _, c := range assign {
				counts[c]++
			}
			for c := 0; c < k; c++ { // an empty cluster takes the worst-fitting image of a bigger one
				if counts[c] > 0 {
					continue
				}
				wi, ws := -1, float32(math.Inf(1))
				for i := 0; i < n; i++ {
					ac := assign[i]
					if counts[ac] > 1 {
						if s := dotProduct(z[i*dim:(i+1)*dim], cent[ac*dim:(ac+1)*dim]); s < ws {
							wi, ws = i, s
						}
					}
				}
				if wi >= 0 {
					counts[assign[wi]]--
					assign[wi], counts[c] = c, 1
				}
			}
			clear(sums)
			for i, c := range assign {
				zi := z[i*dim : (i+1)*dim]
				sc := sums[c*dim : (c+1)*dim]
				for j := 0; j < dim; j++ {
					sc[j] += zi[j]
				}
			}
			for c := 0; c < k; c++ {
				sc := sums[c*dim : (c+1)*dim]
				if dotProduct(sc, sc) > 0 {
					unit32(sc)
					copy(cent[c*dim:(c+1)*dim], sc)
				}
			}
			if slices.Equal(prev, assign) { // compared after the repair: identical images converge too
				break
			}
		}
		var score float64
		for i, c := range assign {
			score += float64(dotProduct(z[i*dim:(i+1)*dim], cent[c*dim:(c+1)*dim]))
		}
		if score > bestScore {
			bestScore = score
			copy(best, assign)
		}
	}
	return best
}

// seedPlusPlusSlab picks k starting centres into cent (k*dim float32 slab): the first at random,
// each next one with a chance that grows with its squared cosine distance to the nearest centre.
func seedPlusPlusSlab(z []float32, n, dim, k int, rng *rand.Rand, cent []float32, chosen []int, d2 []float64) {
	chosen = chosen[:0]
	chosen = append(chosen, rng.IntN(n))
	for len(chosen) < k {
		var total float64
		lastIdx := chosen[len(chosen)-1]
		last := z[lastIdx*dim : (lastIdx+1)*dim]
		for i := 0; i < n; i++ {
			d := math.Max(0, 1-float64(dotProduct(z[i*dim:(i+1)*dim], last)))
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
			for i := 0; i < n; i++ {
				if !slices.Contains(chosen, i) {
					pick = i
					break
				}
			}
		}
		chosen = append(chosen, pick)
	}
	for c, i := range chosen {
		copy(cent[c*dim:(c+1)*dim], z[i*dim:(i+1)*dim])
	}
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
	if !l.hasBudget(e.Auth.Id) {
		return e.Error(http.StatusTooManyRequests, "daily limit reached", nil)
	}
	select {
	case l.slots <- struct{}{}:
		defer func() { <-l.slots }()
	default:
		return e.Error(http.StatusServiceUnavailable, "busy, try again", nil)
	}

	// Per group up to conceptThumbs thumbnails, best fit first. A group with no readable image stays unnamed.
	// Batch-fetch records and open one filesystem; load the first conceptThumbs per group concurrently.
	recIDs := make([]string, 0, len(todo)*conceptThumbs)
	seenRec := make(map[string]struct{}, len(todo)*conceptThumbs)
	for _, gi := range todo {
		for _, m := range a.Groups[gi].Members[:min(conceptThumbs, len(a.Groups[gi].Members))] {
			if _, ok := seenRec[m.ID]; !ok {
				seenRec[m.ID] = struct{}{}
				recIDs = append(recIDs, m.ID)
			}
		}
	}
	recsByID := map[string]*core.Record{}
	if len(recIDs) > 0 {
		fetched, err := e.App.FindRecordsByIds("inspirations", recIDs)
		if err != nil {
			return e.InternalServerError("", err)
		}
		for _, r := range fetched {
			if r.GetString("user_id") == e.Auth.Id {
				recsByID[r.Id] = r
			}
		}
	}
	fsys, fsErr := e.App.NewFilesystem()
	if fsErr != nil {
		return e.InternalServerError("", fsErr)
	}
	defer fsys.Close()

	type thumbJob struct {
		groupIdx int
		slotIdx  int
		rec      *core.Record
	}
	groupImgs := make([][]aiImage, len(todo))
	groupOK := make([][]bool, len(todo))
	var jobs []thumbJob
	for ti, gi := range todo {
		limit := min(conceptThumbs, len(a.Groups[gi].Members))
		groupImgs[ti] = make([]aiImage, limit)
		groupOK[ti] = make([]bool, limit)
		for si := 0; si < limit; si++ {
			if r := recsByID[a.Groups[gi].Members[si].ID]; r != nil {
				jobs = append(jobs, thumbJob{groupIdx: ti, slotIdx: si, rec: r})
			}
		}
	}
	done := e.Request.Context().Done()
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	for _, job := range jobs {
		wg.Add(1)
		go func(j thumbJob) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-done:
				return
			}
			raw, err := thumbBytesFS(fsys, j.rec, done)
			if err != nil {
				return
			}
			img, err := viewOfBytes(raw, j.rec)
			if err != nil {
				return
			}
			groupImgs[j.groupIdx][j.slotIdx] = img
			groupOK[j.groupIdx][j.slotIdx] = true
		}(job)
	}
	wg.Wait()
	if e.Request.Context().Err() != nil {
		return nil
	}

	var parts []any
	var named []int
	sent := 0 // thumbnails sent
	for ti, gi := range todo {
		var imgs []any
		for si, ok := range groupOK[ti] {
			if ok {
				img := groupImgs[ti][si]
				imgs = append(imgs, map[string]any{"inline_data": map[string]any{"mime_type": img.mime, "data": img.b64}})
			}
		}
		// Fallback: if any of the top conceptThumbs failed to decode, scan later members.
		if len(imgs) < conceptThumbs && len(a.Groups[gi].Members) > conceptThumbs {
			for _, m := range a.Groups[gi].Members[conceptThumbs:] {
				if len(imgs) == conceptThumbs {
					break
				}
				r := recsByID[m.ID]
				if r == nil {
					fetched, err := e.App.FindRecordById("inspirations", m.ID)
					if err != nil || fetched.GetString("user_id") != e.Auth.Id {
						continue
					}
					r = fetched
					recsByID[m.ID] = r
				}
				raw, err := thumbBytesFS(fsys, r, done)
				if err != nil {
					continue
				}
				img, err := viewOfBytes(raw, r)
				if err != nil {
					continue
				}
				imgs = append(imgs, map[string]any{"inline_data": map[string]any{"mime_type": img.mime, "data": img.b64}})
			}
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
	text, tokens, err := l.generateConceptNames(e.Request.Context(), parts)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return nil
		}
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
		existing, err := tx.FindRecordsByFilter("concept_names", "user_id = {:u} && project = {:p}", "", 0, 0,
			dbx.Params{"u": e.Auth.Id, "p": project})
		if err != nil {
			return err
		}
		existingSets := make([]map[string]bool, len(existing))
		for ei, er := range existing {
			var mids []string
			if er.UnmarshalJSONField("members", &mids) == nil {
				s := make(map[string]bool, len(mids))
				for _, id := range mids {
					s[id] = true
				}
				existingSets[ei] = s
			}
		}
		deleted := make([]bool, len(existing))
		for i, gi := range named {
			g := &a.Groups[gi]
			g.Name, g.Why = names[i].Name, names[i].Why
			ids := make([]string, len(g.Members))
			curSet := make(map[string]bool, len(g.Members))
			for j, m := range g.Members {
				ids[j] = m.ID
				curSet[m.ID] = true
			}
			sort.Strings(ids)
			for ei, es := range existingSets {
				if !deleted[ei] && len(es) > 0 && jaccard(curSet, es) >= conceptNameJac {
					deleted[ei] = true
					if err := tx.Delete(existing[ei]); err != nil {
						return err
					}
				}
			}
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
func (l *Labeler) generateConceptNames(ctx context.Context, parts []any) (string, int, error) {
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
	out, err := geminiPostRetry(ctx, l.client, l.cfg.Key, url, body, l.cfg.RetryDelay)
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
