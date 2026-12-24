package mb

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"math"
	"net/http"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf8"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
)

// Search by meaning, similar images, near-duplicates and label suggestions from neighbours. All of
// it reads the image_features rows through a per-user in-memory index: unit vectors packed in one
// contiguous float32 slab for linear cache locality and unrolled/parallel dot products.

const (
	dupMaxDistance = 6    // bits of 64 that may differ for "the same picture"
	dupMaxPairs    = 200  // pairs returned by /duplicates
	knnK           = 15   // labeled neighbours that vote
	knnPool        = 60   // nearest images looked at to find knnK labeled ones
	knnSharp       = 20.0 // a neighbour 0.05 less similar than the best one counts e^-1 as much
	knnTagMin      = 0.35 // share of the vote a tag needs
	knnLevelMin    = 0.4
	knnMinVotes    = 2  // a label seen on one neighbour only is not a pattern
	idxMaxUsers    = 16 // cached users; least-recently-used is evicted when full
	// "Similar" keeps an image only when it stands out from the user's other images: its score must
	// be simZ standard deviations above their mean. On the owner's 50 images (Nov 2026) this raised
	// the share of shown images that share a tag from 0.52 (top 12) to 0.76, about 3 per image.
	simZ       = 1.5
	simMinPool = 8 // fewer other images: the spread says nothing, keep them all
	// Search by meaning keeps the images whose score is searchZ standard deviations above the mean of
	// all the user's images. A text is less like a picture than a picture is, so the bar is lower than
	// simZ. On the owner's 57 images (Dec 2026, 12 queries named after their tags), against the old
	// fixed 24: precision 0.37 -> 0.62, recall 0.81 -> 0.59, F1 0.45 -> 0.57, about 9 shown.
	searchZ     = 1.0
	parMinVecs  = 1024
	dupHashMinN = 64
)

type vecEntry struct {
	id, project string
	vecPos      int    // index into embIdx / vecs (row vecPos*dim); -1 when not embedded
	basis       string // the view the vector was made from (see basisOf)
	hash        uint64
	hasHash     bool
}

type userIndex struct {
	mu       sync.RWMutex
	model    string
	dim      int
	entries  []vecEntry
	byID     map[string]int
	embIdx   []int     // entry index for each dense row in vecs
	vecs     []float32 // contiguous slab: len(embIdx) * dim
	lastUsed atomic.Uint64
}

type hit struct {
	ID    string  `json:"id"`
	Score float64 `json:"score"`
}

type idxBuild struct {
	done chan struct{}
	gen  uint64
	ix   *userIndex
	err  error
	// superseded: a change landed during the build, so waiters must not get its result.
	superseded bool
}

// The key is the user id alone: a hook gets another core.App value than a request does (a wrapper
// or the transaction), so the app cannot be part of it. Ids are random and unique.
var idxCache = struct {
	sync.RWMutex
	m        map[string]*userIndex
	gen      map[string]uint64
	building map[string]*idxBuild
	clock    atomic.Uint64
}{
	m:        map[string]*userIndex{},
	gen:      map[string]uint64{},
	building: map[string]*idxBuild{},
}

// idxBuildHook runs between the index query and the caching (tests only).
var idxBuildHook func()

func dropIndex(uid string) {
	if uid == "" {
		return
	}
	idxCache.Lock()
	delete(idxCache.m, uid)
	idxCache.gen[uid]++
	idxCache.Unlock()
}

// dotProduct computes the dot product of two equal-length float32 slices using 8 independent
// accumulators to saturate FP pipelines and eliminate bounds checks.
func dotProduct(a, b []float32) float32 {
	n := len(a)
	if n == 0 {
		return 0
	}
	_ = a[n-1]
	_ = b[n-1]
	var s0, s1, s2, s3, s4, s5, s6, s7 float32
	i := 0
	for ; i+7 < n; i += 8 {
		s0 += a[i] * b[i]
		s1 += a[i+1] * b[i+1]
		s2 += a[i+2] * b[i+2]
		s3 += a[i+3] * b[i+3]
		s4 += a[i+4] * b[i+4]
		s5 += a[i+5] * b[i+5]
		s6 += a[i+6] * b[i+6]
		s7 += a[i+7] * b[i+7]
	}
	s := ((s0 + s1) + (s2 + s3)) + ((s4 + s5) + (s6 + s7))
	for ; i < n; i++ {
		s += a[i] * b[i]
	}
	return s
}

func (ix *userIndex) vecAtLocked(entryIdx int) []float32 {
	pos := ix.entries[entryIdx].vecPos
	if pos < 0 || ix.dim == 0 {
		return nil
	}
	off := pos * ix.dim
	return ix.vecs[off : off+ix.dim]
}

// removeVecLocked swap-removes the vector slot of entryIdx from the dense slab.
func (ix *userIndex) removeVecLocked(entryIdx int) {
	pos := ix.entries[entryIdx].vecPos
	if pos < 0 {
		return
	}
	lastPos := len(ix.embIdx) - 1
	if pos != lastPos {
		movedEntry := ix.embIdx[lastPos]
		ix.embIdx[pos] = movedEntry
		ix.entries[movedEntry].vecPos = pos
		copy(ix.vecs[pos*ix.dim:(pos+1)*ix.dim], ix.vecs[lastPos*ix.dim:(lastPos+1)*ix.dim])
	}
	ix.embIdx = ix.embIdx[:lastPos]
	ix.vecs = ix.vecs[:lastPos*ix.dim]
	ix.entries[entryIdx].vecPos = -1
}

// setVecLocked inserts or updates the vector of entryIdx in the dense slab.
// Returns false if the vector dimension does not match the index dimension.
func (ix *userIndex) setVecLocked(entryIdx int, v []float32) bool {
	if len(v) == 0 {
		ix.removeVecLocked(entryIdx)
		return true
	}
	if ix.dim == 0 {
		ix.dim = len(v)
	} else if len(v) != ix.dim {
		return false
	}
	pos := ix.entries[entryIdx].vecPos
	if pos >= 0 {
		copy(ix.vecs[pos*ix.dim:(pos+1)*ix.dim], v)
		return true
	}
	pos = len(ix.embIdx)
	ix.embIdx = append(ix.embIdx, entryIdx)
	ix.vecs = append(ix.vecs, v...)
	ix.entries[entryIdx].vecPos = pos
	return true
}

// updateProject updates an inspiration's project in-place when cached (O(1) instead of full rebuild).
func updateIndexProject(uid, id, project string) {
	if uid == "" {
		return
	}
	idxCache.Lock()
	idxCache.gen[uid]++
	ix := idxCache.m[uid]
	idxCache.Unlock()
	if ix == nil {
		return
	}
	ix.mu.Lock()
	if i, ok := ix.byID[id]; ok {
		ix.entries[i].project = project
	}
	ix.mu.Unlock()
}

// deleteIndexEntry removes a deleted inspiration in-place when cached (O(1) instead of full rebuild).
func deleteIndexEntry(uid, id string) {
	if uid == "" {
		return
	}
	idxCache.Lock()
	idxCache.gen[uid]++
	ix := idxCache.m[uid]
	idxCache.Unlock()
	if ix == nil {
		return
	}
	ix.mu.Lock()
	if i, ok := ix.byID[id]; ok {
		ix.removeVecLocked(i)
		last := len(ix.entries) - 1
		if i != last {
			moved := ix.entries[last]
			ix.entries[i] = moved
			ix.byID[moved.id] = i
			if moved.vecPos >= 0 {
				ix.embIdx[moved.vecPos] = i
			}
		}
		ix.entries = ix.entries[:last]
		delete(ix.byID, id)
	}
	ix.mu.Unlock()
}

// upsertIndexFeature applies a single image_features row change in-place when the user's index is
// cached, falling back to dropIndex on dimension change or missing inspiration.
// rootApp is the server app passed to bindSemantic (e.App inside a hook can be a tx wrapper).
func upsertIndexFeature(rootApp, hookApp core.App, f *core.Record) {
	uid := f.GetString("user_id")
	if uid == "" {
		return
	}
	idxCache.Lock()
	idxCache.gen[uid]++
	myGen := idxCache.gen[uid]
	ix := idxCache.m[uid]
	idxCache.Unlock()
	if ix == nil {
		return
	}
	insID := f.GetString("inspiration_id")
	ins, err := hookApp.FindRecordById("inspirations", insID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			deleteIndexEntry(uid, insID)
		} else {
			dropIndex(uid) // a passing DB error: rebuild later rather than lose a valid entry
		}
		return
	}
	model := ""
	if m := embedderOf(rootApp); m != nil {
		model = m.cfg.Model
	}
	var vec []float32
	var basis string
	var h uint64
	var hasH bool
	if f.GetString("image") == ins.GetString("image") {
		if model == "" || f.GetString("model") == model {
			vec = decodeVec(f.GetString("vec"))
			basis = f.GetString("basis")
		}
		h, hasH = parseHash(f.GetString("phash"))
	}
	// Lock order is idxCache before ix.mu everywhere (nothing takes idxCache while holding ix.mu).
	// Holding the read lock keeps a delete or move from landing between the check and the insert.
	idxCache.RLock()
	if idxCache.m[uid] != ix {
		idxCache.RUnlock()
		return // dropped or rebuilt meanwhile: the new index reads the DB itself
	}
	current := idxCache.gen[uid] == myGen
	ix.mu.Lock()
	if model != "" && ix.model != "" && ix.model != model {
		ix.mu.Unlock()
		idxCache.RUnlock()
		dropIndex(uid)
		return
	}
	i, ok := ix.byID[insID]
	if !ok {
		if !current {
			// Another change (maybe a delete of this image) came after this one: do not bring it back.
			ix.mu.Unlock()
			idxCache.RUnlock()
			dropIndex(uid)
			return
		}
		i = len(ix.entries)
		ix.entries = append(ix.entries, vecEntry{id: insID, project: ins.GetString("project_id"), vecPos: -1})
		ix.byID[insID] = i
	}
	// An existing entry keeps its project: moves are applied by updateIndexProject, and this record
	// may be older than a move that already landed.
	ix.entries[i].basis = basis
	ix.entries[i].hash = h
	ix.entries[i].hasHash = hasH
	fits := ix.setVecLocked(i, vec)
	ix.mu.Unlock()
	idxCache.RUnlock()
	if !fits {
		dropIndex(uid)
	}
}

// userIdx returns the cached index of a user, building it when there is none. Concurrent cold
// callers for the same user share a single DB query and decode.
func userIdx(app core.App, uid string) (*userIndex, error) {
	idxCache.RLock()
	ix := idxCache.m[uid]
	if ix != nil {
		ix.lastUsed.Store(idxCache.clock.Add(1))
		idxCache.RUnlock()
		return ix, nil
	}
	idxCache.RUnlock()

	for {
		var b *idxBuild
		var gen uint64
		idxCache.Lock()
		if ix = idxCache.m[uid]; ix != nil {
			ix.lastUsed.Store(idxCache.clock.Add(1))
			idxCache.Unlock()
			return ix, nil
		}
		gen = idxCache.gen[uid]
		if idxBuildHook == nil {
			if existing := idxCache.building[uid]; existing != nil && existing.gen == gen {
				idxCache.Unlock()
				<-existing.done
				if existing.superseded {
					continue // built from data older than a change: look again
				}
				return existing.ix, existing.err
			}
			b = &idxBuild{done: make(chan struct{}), gen: gen}
			idxCache.building[uid] = b
		}
		idxCache.Unlock()

		ix, err := buildUserIdx(app, uid)
		if err != nil {
			if b != nil {
				b.err = err
				idxCache.Lock()
				if idxCache.building[uid] == b {
					delete(idxCache.building, uid)
				}
				idxCache.Unlock()
				close(b.done)
			}
			return nil, err
		}

		idxCache.Lock()
		current := gen == idxCache.gen[uid]
		if current {
			if len(idxCache.m) >= idxMaxUsers {
				evictOldestIdxLocked()
			}
			ix.lastUsed.Store(idxCache.clock.Add(1))
			idxCache.m[uid] = ix
		}
		if b != nil {
			if current {
				b.ix = ix
			} else {
				b.superseded = true
			}
			if idxCache.building[uid] == b {
				delete(idxCache.building, uid)
			}
		}
		idxCache.Unlock()
		if b != nil {
			close(b.done)
		}
		// The builder itself answers with what it read (one request may race a change), but the
		// index is not cached when superseded; waiters build again against the new generation.
		return ix, nil
	}
}

func evictOldestIdxLocked() {
	var oldestKey string
	var oldestTime uint64 = math.MaxUint64
	for k, v := range idxCache.m {
		if t := v.lastUsed.Load(); t < oldestTime {
			oldestTime = t
			oldestKey = k
		}
	}
	if oldestKey != "" {
		delete(idxCache.m, oldestKey)
	}
}

func buildUserIdx(app core.App, uid string) (*userIndex, error) {
	var rows []struct {
		Id        string `db:"id"`
		Project   string `db:"project"`
		Vec       string `db:"vec"`
		Phash     string `db:"phash"`
		Model     string `db:"model"`
		FeatImage string `db:"feat_image"`
		Image     string `db:"image"`
		Basis     string `db:"basis"`
	}
	err := app.DB().NewQuery(`SELECT f.inspiration_id AS id, COALESCE(i.project_id, '') AS project, f.vec AS vec, f.phash AS phash,
		f.model AS model, f.image AS feat_image, i.image AS image, COALESCE(f.basis, '') AS basis
		FROM image_features f JOIN inspirations i ON i.id = f.inspiration_id WHERE f.user_id = {:u}`).
		Bind(dbx.Params{"u": uid}).All(&rows)
	if err != nil {
		return nil, err
	}
	if idxBuildHook != nil {
		idxBuildHook()
	}
	model := ""
	expectedDim := 0
	if m := embedderOf(app); m != nil {
		model = m.cfg.Model
		expectedDim = m.cfg.Dim
	}
	ix := &userIndex{
		model:   model,
		entries: make([]vecEntry, 0, len(rows)),
		byID:    make(map[string]int, len(rows)),
		embIdx:  make([]int, 0, len(rows)),
	}
	// Only rows whose vector can count get a slab slot: hash-only rows must not reserve one.
	eligible := 0
	for _, r := range rows {
		if r.FeatImage == r.Image && (model == "" || r.Model == model) && r.Vec != "" {
			eligible++
		}
	}
	if expectedDim > 0 {
		// The configured size wins: an older vector of another size cannot claim the slab first.
		ix.dim = expectedDim
		if eligible > 0 {
			ix.vecs = make([]float32, 0, eligible*expectedDim)
		}
	}
	var rawBuf []byte
	for _, r := range rows {
		idx := len(ix.entries)
		en := vecEntry{id: r.Id, project: r.Project, vecPos: -1}
		// Data of a file that was replaced does not count, and neither does a vector of another model.
		if r.FeatImage == r.Image {
			if (model == "" || r.Model == model) && r.Vec != "" {
				need := base64.StdEncoding.DecodedLen(len(r.Vec))
				if cap(rawBuf) < need {
					rawBuf = make([]byte, need)
				}
				n, decErr := base64.StdEncoding.Decode(rawBuf[:need], []byte(r.Vec))
				if decErr == nil && n > 0 && n%4 == 0 {
					d := n / 4
					if ix.dim == 0 {
						ix.dim = d
						ix.vecs = make([]float32, 0, eligible*d)
					}
					if d == ix.dim {
						en.vecPos = len(ix.embIdx)
						en.basis = r.Basis
						ix.embIdx = append(ix.embIdx, idx)
						base := len(ix.vecs)
						ix.vecs = slices.Grow(ix.vecs, d)[:base+d]
						dst := ix.vecs[base : base+d]
						for j := 0; j < d; j++ {
							dst[j] = math.Float32frombits(binary.LittleEndian.Uint32(rawBuf[4*j:]))
						}
					}
				}
			}
			en.hash, en.hasHash = parseHash(r.Phash)
		}
		ix.byID[r.Id] = idx
		ix.entries = append(ix.entries, en)
	}
	return ix, nil
}

// hitBetter reports whether a ranks ahead of b (higher score wins; lower ID breaks ties).
func hitBetter(a, b hit) bool {
	if a.Score != b.Score {
		return a.Score > b.Score
	}
	return a.ID < b.ID
}

// minHeapPush maintains a min-heap of the top `limit` hits (root h[0] is the worst among top-K).
func minHeapInsert(h []hit, item hit, limit int) []hit {
	if len(h) < limit {
		h = append(h, item)
		i := len(h) - 1
		for i > 0 {
			p := (i - 1) / 2
			if !hitBetter(h[p], h[i]) {
				break
			}
			h[p], h[i] = h[i], h[p]
			i = p
		}
		return h
	}
	if !hitBetter(item, h[0]) {
		return h
	}
	h[0] = item
	n := len(h)
	i := 0
	for {
		l, r := 2*i+1, 2*i+2
		worst := i
		if l < n && hitBetter(h[worst], h[l]) {
			worst = l
		}
		if r < n && hitBetter(h[worst], h[r]) {
			worst = r
		}
		if worst == i {
			break
		}
		h[i], h[worst] = h[worst], h[i]
		i = worst
	}
	return h
}

func numWorkers(n int) int {
	if n < parMinVecs {
		return 1
	}
	w := runtime.GOMAXPROCS(0)
	if w > 4 {
		w = 4
	}
	if w < 1 {
		return 1
	}
	return w
}

// top returns the limit entries most similar to q, best first. keep filters, skip is left out.
func (ix *userIndex) top(q []float32, keep func(*vecEntry) bool, skip string, limit int) []hit {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	m := len(ix.embIdx)
	if m == 0 || limit <= 0 || len(q) != ix.dim {
		return []hit{}
	}
	dim := ix.dim
	vecs := ix.vecs
	embIdx := ix.embIdx
	entries := ix.entries
	workers := numWorkers(m)

	scanRange := func(start, end int) []hit {
		capHint := min(limit, end-start)
		if capHint < 0 {
			capHint = 0
		}
		out := make([]hit, 0, capHint)
		for r := start; r < end; r++ {
			en := &entries[embIdx[r]]
			if en.id == skip || (keep != nil && !keep(en)) {
				continue
			}
			off := r * dim
			dot := float64(dotProduct(q, vecs[off:off+dim]))
			if limit < m {
				out = minHeapInsert(out, hit{ID: en.id, Score: dot}, limit)
			} else {
				out = append(out, hit{ID: en.id, Score: dot})
			}
		}
		return out
	}

	var out []hit
	if workers == 1 {
		out = scanRange(0, m)
	} else {
		partials := make([][]hit, workers)
		var wg sync.WaitGroup
		chunk := (m + workers - 1) / workers
		for w := 0; w < workers; w++ {
			s := w * chunk
			if s >= m {
				break
			}
			e := min(s+chunk, m)
			wg.Add(1)
			go func(idx, start, end int) {
				defer wg.Done()
				partials[idx] = scanRange(start, end)
			}(w, s, e)
		}
		wg.Wait()
		if limit < m {
			out = make([]hit, 0, limit)
			for _, part := range partials {
				for _, item := range part {
					out = minHeapInsert(out, item, limit)
				}
			}
		} else {
			out = make([]hit, 0, m)
			for _, part := range partials {
				out = append(out, part...)
			}
		}
	}

	sort.Slice(out, func(a, b int) bool { return hitBetter(out[a], out[b]) })
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

// similar computes the user's similar images to id in one pass over the flat vector slab without
// sorting the full library. When all is false, hasOther reports whether any image outside project
// passed the cutoff.
func (ix *userIndex) similar(id, project string, all bool, limit int) (ready bool, hits []hit, hasOther bool) {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	i, found := ix.byID[id]
	if !found || ix.entries[i].vecPos < 0 || ix.dim == 0 {
		return false, []hit{}, false
	}
	m := len(ix.embIdx)
	if m <= 1 {
		return true, []hit{}, false
	}
	dim := ix.dim
	vecs := ix.vecs
	embIdx := ix.embIdx
	entries := ix.entries
	qPos := entries[i].vecPos
	q := vecs[qPos*dim : (qPos+1)*dim]

	// Score every embedded entry in parallel when the library is large.
	allScores := make([]float64, m)
	workers := numWorkers(m)
	if workers == 1 {
		for r := 0; r < m; r++ {
			if r == qPos {
				continue
			}
			off := r * dim
			allScores[r] = float64(dotProduct(q, vecs[off:off+dim]))
		}
	} else {
		var wg sync.WaitGroup
		chunk := (m + workers - 1) / workers
		for w := 0; w < workers; w++ {
			s := w * chunk
			if s >= m {
				break
			}
			e := min(s+chunk, m)
			wg.Add(1)
			go func(start, end int) {
				defer wg.Done()
				for r := start; r < end; r++ {
					if r == qPos {
						continue
					}
					off := r * dim
					allScores[r] = float64(dotProduct(q, vecs[off:off+dim]))
				}
			}(s, e)
		}
		wg.Wait()
	}

	// Compute the exact same cutoff as SimilarCutoff over all other images (m-1 scores).
	nOther := m - 1
	var cut float64
	if nOther < simMinPool {
		cut = math.Inf(-1)
	} else {
		var sum float64
		best, worst := math.Inf(-1), math.Inf(1)
		for r := 0; r < m; r++ {
			if r == qPos {
				continue
			}
			s := allScores[r]
			sum += s
			if s > best {
				best = s
			}
			if s < worst {
				worst = s
			}
		}
		if best == worst {
			cut = best
		} else {
			mean := sum / float64(nOther)
			var sq float64
			for r := 0; r < m; r++ {
				if r == qPos {
					continue
				}
				d := allScores[r] - mean
				sq += d * d
			}
			cut = mean + simZ*math.Sqrt(sq/float64(nOther))
		}
	}

	// Collect only entries that pass the cutoff (typically a tiny fraction of m).
	hits = make([]hit, 0, min(limit, 16))
	for r := 0; r < m; r++ {
		if r == qPos {
			continue
		}
		s := allScores[r]
		if s < cut {
			continue
		}
		en := &entries[embIdx[r]]
		if all || en.project == project {
			if limit > 0 {
				hits = minHeapInsert(hits, hit{ID: en.id, Score: s}, limit)
			}
		} else {
			hasOther = true
		}
	}
	sort.Slice(hits, func(a, b int) bool { return hitBetter(hits[a], hits[b]) })
	return true, hits, hasOther
}

// bindSemantic keeps a user's cached index in sync when their vectors, hashes or projects change.
func bindSemantic(app core.App) {
	upsertFeat := func(e *core.RecordEvent) error {
		upsertIndexFeature(app, e.App, e.Record)
		return e.Next()
	}
	app.OnRecordAfterCreateSuccess("image_features").BindFunc(upsertFeat)
	app.OnRecordAfterUpdateSuccess("image_features").BindFunc(upsertFeat)
	app.OnRecordAfterDeleteSuccess("image_features").BindFunc(func(e *core.RecordEvent) error {
		deleteIndexEntry(e.Record.GetString("user_id"), e.Record.GetString("inspiration_id"))
		return e.Next()
	})
	app.OnRecordAfterDeleteSuccess("inspirations").BindFunc(func(e *core.RecordEvent) error {
		deleteIndexEntry(e.Record.GetString("user_id"), e.Record.Id)
		return e.Next()
	})
	app.OnRecordAfterUpdateSuccess("inspirations").BindFunc(func(e *core.RecordEvent) error {
		if e.Record.GetString("project_id") != e.Record.Original().GetString("project_id") {
			updateIndexProject(e.Record.GetString("user_id"), e.Record.Id, e.Record.GetString("project_id"))
		}
		return e.Next()
	})
}

func bindSemanticRoutes(g *router.RouterGroup[*core.RequestEvent]) {
	g.GET("/search", handleSearch)
	g.GET("/embed/status", handleEmbedStatus)
	g.GET("/duplicates", handleDuplicates)
	g.GET("/inspirations/{id}/similar", handleSimilar)
	g.GET("/inspirations/{id}/knn-suggest", handleKnnSuggest)
}

func limitParam(e *core.RequestEvent, def, max int) int {
	n, err := strconv.Atoi(e.Request.URL.Query().Get("limit"))
	if err != nil || n < 1 {
		return def
	}
	return min(n, max)
}

// ownedProject reads ?project=. ok is false (and the answer is sent) when it is not the user's.
func ownedProject(e *core.RequestEvent) (id string, ok bool, err error) {
	id = e.Request.URL.Query().Get("project")
	if id != "" && !ownsProject(e.App, e.Auth.Id, id) {
		return "", false, e.Error(http.StatusNotFound, tr(e.Request, "Το project δεν βρέθηκε.", "Project not found."), nil)
	}
	return id, true, nil
}

var errNoEmbeddings = errors.New("search by meaning is off: the user has not agreed to embeddings, or the server has no key")

// search returns the user's images in project ("" = all) whose similarity to q stands out above the
// mean of ALL the user's embedded images by searchZ standard deviations (at least 1 in-scope image,
// at most limit), without sorting the full library.
func (ix *userIndex) search(q []float32, project string, limit int) []hit {
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	m := len(ix.embIdx)
	if m == 0 || limit <= 0 || len(q) != ix.dim {
		return []hit{}
	}
	dim := ix.dim
	vecs := ix.vecs
	embIdx := ix.embIdx
	entries := ix.entries

	allScores := make([]float64, m)
	workers := numWorkers(m)
	if workers == 1 {
		for r := 0; r < m; r++ {
			off := r * dim
			allScores[r] = float64(dotProduct(q, vecs[off:off+dim]))
		}
	} else {
		var wg sync.WaitGroup
		chunk := (m + workers - 1) / workers
		for w := 0; w < workers; w++ {
			s := w * chunk
			if s >= m {
				break
			}
			e := min(s+chunk, m)
			wg.Add(1)
			go func(start, end int) {
				defer wg.Done()
				for r := start; r < end; r++ {
					off := r * dim
					allScores[r] = float64(dotProduct(q, vecs[off:off+dim]))
				}
			}(s, e)
		}
		wg.Wait()
	}

	cut := cutoff(allScores, searchZ)
	hits := make([]hit, 0, min(limit, 16))
	var bestHit hit
	hasBest := false
	for r := 0; r < m; r++ {
		en := &entries[embIdx[r]]
		if project != "" && en.project != project {
			continue
		}
		cand := hit{ID: en.id, Score: allScores[r]}
		if !hasBest || hitBetter(cand, bestHit) {
			bestHit = cand
			hasBest = true
		}
		if cand.Score >= cut {
			hits = minHeapInsert(hits, cand, limit)
		}
	}
	if len(hits) == 0 {
		if hasBest {
			return []hit{bestHit}
		}
		return []hit{}
	}
	sort.Slice(hits, func(a, b int) bool { return hitBetter(hits[a], hits[b]) })
	return hits
}

// searchByMeaning embeds the text and returns, best first, the user's images that stand out for it
// (see searchZ; at least one, at most limit; project "" = all).
// project must already be checked as the user's. Loads the user's index concurrently with the
// remote query embedding so DB/decode work overlaps network RTT.
func searchByMeaning(app core.App, user *core.Record, q, project string, limit int) ([]hit, error) {
	return searchByMeaningContext(context.Background(), app, user, q, project, limit)
}

func searchByMeaningContext(ctx context.Context, app core.App, user *core.Record, q, project string, limit int) ([]hit, error) {
	m := embedderOf(app)
	if m == nil || !user.GetBool("embed_enabled") {
		return nil, errNoEmbeddings
	}
	var (
		ix    *userIndex
		ixErr error
		wg    sync.WaitGroup
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		ix, ixErr = userIdx(app, user.Id)
	}()
	qv, err := m.EmbedQueryContext(ctx, user.Id, q)
	wg.Wait()
	if err != nil {
		return nil, err
	}
	if ixErr != nil {
		return nil, ixErr
	}
	return ix.search(qv, project, limit), nil
}

func handleSearch(e *core.RequestEvent) error {
	q := strings.TrimSpace(e.Request.URL.Query().Get("q"))
	if q == "" || utf8.RuneCountInString(q) > 500 {
		return e.BadRequestError(tr(e.Request, "Γράψε τι ψάχνεις (έως 500 χαρακτήρες).", "Write what you look for (up to 500 characters)."), nil)
	}
	project, ok, err := ownedProject(e)
	if !ok {
		return err
	}
	hits, err := searchByMeaningContext(e.Request.Context(), e.App, e.Auth, q, project, limitParam(e, 24, 100))
	switch {
	case errors.Is(err, errNoEmbeddings):
		return e.JSON(http.StatusOK, map[string]any{"enabled": false, "results": []hit{}})
	case errors.Is(err, errAILimit):
		return e.Error(http.StatusTooManyRequests, "daily limit reached", nil)
	case err != nil:
		e.App.Logger().Warn("search failed", "error", err.Error())
		return e.Error(http.StatusBadGateway, "model failed", nil)
	}
	return e.JSON(http.StatusOK, map[string]any{"enabled": true, "results": hits})
}

// ownedInspiration loads the inspiration of the path for the signed-in user.
func ownedInspiration(e *core.RequestEvent) (*core.Record, error) {
	r, err := e.App.FindRecordById("inspirations", e.Request.PathValue("id"))
	if err != nil || r.GetString("user_id") != e.Auth.Id {
		return nil, notFound(e)
	}
	return r, nil
}

// similarTo returns the images most like the user's image id, best first. all=false keeps to the
// image's own project. ready is false while the image has no vector.
func similarTo(app core.App, uid, id string, all bool, limit int) (ready bool, hits []hit, err error) {
	ready, hits, _, err = similarToExt(app, uid, id, all, limit)
	return ready, hits, err
}

func similarToExt(app core.App, uid, id string, all bool, limit int) (ready bool, hits []hit, hasOther bool, err error) {
	r, err := app.FindRecordById("inspirations", id)
	if err != nil || r.GetString("user_id") != uid {
		return false, nil, false, errNotFound
	}
	ix, err := userIdx(app, uid)
	if err != nil {
		return false, nil, false, err
	}
	ready, hits, hasOther = ix.similar(id, r.GetString("project_id"), all, limit)
	return ready, hits, hasOther, nil
}

// SimilarCutoff is the lowest score that still counts as "looks alike", given the scores of all the
// user's other images: their mean plus simZ standard deviations. When all scores are exactly equal
// it is that score (float rounding could put the mean a hair above it), so equal scores keep all.
// With fewer than simMinPool scores it is -Inf: every image counts.
func SimilarCutoff(scores []float64) float64 { return cutoff(scores, simZ) }

// cutoff is the mean of the scores plus z standard deviations, with the rules of SimilarCutoff.
func cutoff(scores []float64, z float64) float64 {
	if len(scores) < simMinPool {
		return math.Inf(-1)
	}
	var sum float64
	best, worst := math.Inf(-1), math.Inf(1)
	for _, s := range scores {
		sum += s
		best, worst = max(best, s), min(worst, s)
	}
	if best == worst {
		return best
	}
	mean := sum / float64(len(scores))
	var sq float64
	for _, s := range scores {
		sq += (s - mean) * (s - mean)
	}
	return mean + z*math.Sqrt(sq/float64(len(scores)))
}

func handleSimilar(e *core.RequestEvent) error {
	all := e.Request.URL.Query().Get("scope") == "all"
	ready, hits, hasOther, err := similarToExt(e.App, e.Auth.Id, e.Request.PathValue("id"), all, limitParam(e, 12, 50))
	switch {
	case err == errNotFound:
		return notFound(e)
	case err != nil:
		return e.InternalServerError("", err)
	}
	res := map[string]any{"ready": ready, "results": hits}
	if !all {
		res["has_other"] = hasOther
	}
	return e.JSON(http.StatusOK, res)
}

type dupPair struct {
	A        string `json:"a"`
	B        string `json:"b"`
	Distance int    `json:"distance"`
}

// findDuplicates finds near-duplicate pairs (Hamming distance <= dupMaxDistance) with exact recall:
// O(N) when filtering for one image `only`, and 7-band pigeonhole multi-index hashing for all-pairs.
func (ix *userIndex) findDuplicates(project, only string) []dupPair {
	ix.mu.RLock()
	defer ix.mu.RUnlock()

	if only != "" {
		ti, ok := ix.byID[only]
		if !ok {
			return []dupPair{}
		}
		target := &ix.entries[ti]
		if !target.hasHash || (project != "" && target.project != project) {
			return []dupPair{}
		}
		pairs := []dupPair{}
		for i := range ix.entries {
			if i == ti {
				continue
			}
			en := &ix.entries[i]
			if !en.hasHash || (project != "" && en.project != project) {
				continue
			}
			if d := hamming(target.hash, en.hash); d <= dupMaxDistance {
				if i < ti {
					pairs = append(pairs, dupPair{en.id, target.id, d})
				} else {
					pairs = append(pairs, dupPair{target.id, en.id, d})
				}
			}
		}
		return sortAndCapDups(pairs)
	}

	cand := make([]*vecEntry, 0, len(ix.entries))
	for i := range ix.entries {
		en := &ix.entries[i]
		// A flat picture has phash "flat", so hasHash is false: it would match every other flat one.
		if en.hasHash && (project == "" || en.project == project) {
			cand = append(cand, en)
		}
	}
	n := len(cand)
	pairs := []dupPair{}
	if n < 2 {
		return pairs
	}
	if n <= dupHashMinN {
		for i := 0; i < n; i++ {
			hi := cand[i].hash
			for j := i + 1; j < n; j++ {
				if d := hamming(hi, cand[j].hash); d <= dupMaxDistance {
					pairs = append(pairs, dupPair{cand[i].id, cand[j].id, d})
				}
			}
		}
		return sortAndCapDups(pairs)
	}

	// 7 disjoint partitions of 64 bits (6 x 9 bits + 1 x 10 bits). By the pigeonhole principle, any
	// two hashes within Hamming distance 6 MUST agree identically in at least one band.
	// Uses flat intrusive linked lists (head + next) for zero per-bucket slice allocations.
	var head0, head1, head2, head3, head4, head5 [512]int32
	var head6 [1024]int32
	for i := range head0 {
		head0[i], head1[i], head2[i], head3[i], head4[i], head5[i] = -1, -1, -1, -1, -1, -1
	}
	for i := range head6 {
		head6[i] = -1
	}
	next := make([]int32, n*7)
	seen := make([]uint32, n)

	for i := 0; i < n; i++ {
		h := cand[i].hash
		stamp := uint32(i + 1)
		k0 := h & 0x1ff
		k1 := (h >> 9) & 0x1ff
		k2 := (h >> 18) & 0x1ff
		k3 := (h >> 27) & 0x1ff
		k4 := (h >> 36) & 0x1ff
		k5 := (h >> 45) & 0x1ff
		k6 := (h >> 54) & 0x3ff

		checkChain := func(head int32, band int) {
			for j := head; j >= 0; j = next[int(j)*7+band] {
				if seen[j] == stamp {
					continue
				}
				seen[j] = stamp
				if d := hamming(h, cand[j].hash); d <= dupMaxDistance {
					pairs = append(pairs, dupPair{cand[j].id, cand[i].id, d})
				}
			}
		}
		checkChain(head0[k0], 0)
		checkChain(head1[k1], 1)
		checkChain(head2[k2], 2)
		checkChain(head3[k3], 3)
		checkChain(head4[k4], 4)
		checkChain(head5[k5], 5)
		checkChain(head6[k6], 6)

		base := i * 7
		ii := int32(i)
		next[base+0], head0[k0] = head0[k0], ii
		next[base+1], head1[k1] = head1[k1], ii
		next[base+2], head2[k2] = head2[k2], ii
		next[base+3], head3[k3] = head3[k3], ii
		next[base+4], head4[k4] = head4[k4], ii
		next[base+5], head5[k5] = head5[k5], ii
		next[base+6], head6[k6] = head6[k6], ii
	}
	return sortAndCapDups(pairs)
}

func sortAndCapDups(pairs []dupPair) []dupPair {
	sort.Slice(pairs, func(a, b int) bool {
		if pairs[a].Distance != pairs[b].Distance {
			return pairs[a].Distance < pairs[b].Distance
		}
		if pairs[a].A != pairs[b].A {
			return pairs[a].A < pairs[b].A
		}
		return pairs[a].B < pairs[b].B
	})
	if len(pairs) > dupMaxPairs {
		pairs = pairs[:dupMaxPairs]
	}
	return pairs
}

// handleDuplicates lists pairs of images with almost the same picture. ?project= keeps both inside
// one project; ?id= keeps the pairs that contain that image.
func handleDuplicates(e *core.RequestEvent) error {
	project, ok, err := ownedProject(e)
	if !ok {
		return err
	}
	only := e.Request.URL.Query().Get("id")
	ix, err := userIdx(e.App, e.Auth.Id)
	if err != nil {
		return e.InternalServerError("", err)
	}
	pairs := ix.findDuplicates(project, only)
	return e.JSON(http.StatusOK, map[string]any{"pairs": pairs})
}

// Neighbor is a labeled image near the one we suggest for.
type Neighbor struct {
	Score float64
	Level string // level id, "" for none
	Tags  []string
}

// VoteLabels turns the labels of neighbours into one level and a few tags. A neighbour counts
// e^(sharp*(score-best)): the closest ones decide and far ones barely vote. A label needs a share of
// the weight and at least two neighbours that carry it. Tags in own (already on the image) are left out.
func VoteLabels(ns []Neighbor, own []string) (level string, tags []string) {
	tags = []string{}
	if len(ns) == 0 {
		return "", tags
	}
	best := ns[0].Score
	for _, n := range ns {
		best = math.Max(best, n.Score)
	}
	var total float64
	tagW, tagN := map[string]float64{}, map[string]int{}
	lvW, lvN := map[string]float64{}, map[string]int{}
	for _, n := range ns {
		w := math.Exp(knnSharp * (n.Score - best))
		total += w
		if n.Level != "" {
			lvW[n.Level] += w
			lvN[n.Level]++
		}
		seen := map[string]bool{}
		for _, t := range n.Tags {
			if !seen[t] {
				seen[t] = true
				tagW[t] += w
				tagN[t]++
			}
		}
	}
	for l, w := range lvW {
		if lvN[l] >= knnMinVotes && w/total >= knnLevelMin && (level == "" || w > lvW[level] || (w == lvW[level] && l < level)) {
			level = l
		}
	}
	skip := map[string]bool{}
	for _, t := range own {
		skip[t] = true
	}
	for t, w := range tagW {
		if tagN[t] >= knnMinVotes && w/total >= knnTagMin && !skip[t] {
			tags = append(tags, t)
		}
	}
	sort.Slice(tags, func(a, b int) bool {
		if tagW[tags[a]] != tagW[tags[b]] {
			return tagW[tags[a]] > tagW[tags[b]]
		}
		return tags[a] < tags[b]
	})
	if len(tags) > aiMaxTags {
		tags = tags[:aiMaxTags]
	}
	return level, tags
}

// handleKnnSuggest proposes a level and tags from the labels of the user's most similar images. No
// model call: it only reads the stored vectors.
func handleKnnSuggest(e *core.RequestEvent) error {
	r, err := ownedInspiration(e)
	if r == nil {
		return err
	}
	ix, err := userIdx(e.App, e.Auth.Id)
	if err != nil {
		return e.InternalServerError("", err)
	}
	ix.mu.RLock()
	i, found := ix.byID[r.Id]
	var qv []float32
	if found {
		if v := ix.vecAtLocked(i); len(v) > 0 {
			qv = append([]float32(nil), v...)
		}
	}
	ix.mu.RUnlock()
	if len(qv) == 0 {
		return e.JSON(http.StatusOK, map[string]any{"ready": false, "level": nil, "tags": []string{}})
	}
	near := ix.top(qv, nil, r.Id, knnPool)
	if len(near) == 0 {
		return e.JSON(http.StatusOK, map[string]any{"ready": true, "level": nil, "level_name": nil, "tags": []string{}})
	}
	// Read only id, level and tags (avoid loading 100KB notes and 200KB regions JSON per neighbour).
	idArgs := make([]any, len(near))
	for k, h := range near {
		idArgs[k] = h.ID
	}
	var rows []struct {
		Id    string `db:"id"`
		Level string `db:"level"`
		Tags  string `db:"tags"`
	}
	if err := e.App.DB().Select("id", "level", "tags").From("inspirations").
		Where(dbx.In("id", idArgs...)).All(&rows); err != nil {
		return e.InternalServerError("", err)
	}
	type labelMeta struct {
		level string
		tags  []string
	}
	byID := make(map[string]labelMeta, len(rows))
	for _, row := range rows {
		var tgs []string
		if row.Tags != "" && row.Tags != "null" && row.Tags != "[]" {
			_ = jsonUnmarshal([]byte(row.Tags), &tgs)
		}
		byID[row.Id] = labelMeta{level: row.Level, tags: tgs}
	}
	ns := make([]Neighbor, 0, knnK)
	for _, h := range near {
		meta, ok := byID[h.ID]
		if !ok || (meta.level == "" && len(meta.tags) == 0) {
			continue
		}
		if ns = append(ns, Neighbor{Score: h.Score, Level: meta.level, Tags: meta.tags}); len(ns) == knnK {
			break
		}
	}
	level, tags := VoteLabels(ns, stringList(r.Get("tags")))
	var levelName any
	if level != "" {
		levelName = nilIfEmpty(levelNames(e.App, e.Auth.Id)[level])
	}
	return e.JSON(http.StatusOK, map[string]any{
		"ready": true, "level": nilIfEmpty(level), "level_name": levelName, "tags": tags,
	})
}

func handleEmbedStatus(e *core.RequestEvent) error {
	out := map[string]any{"enabled": false, "consent": e.Auth.GetBool("embed_enabled"), "total": 0, "embedded": 0}
	m := embedderOf(e.App)
	if m == nil {
		return e.JSON(http.StatusOK, out)
	}
	uid := e.Auth.Id
	total, err := e.App.CountRecords("inspirations", dbx.HashExp{"user_id": uid})
	if err != nil {
		return e.InternalServerError("", err)
	}
	done, err := e.App.CountRecords("image_features", dbx.NewExp(
		"user_id = {:u} AND vec != '' AND model = {:m} AND dim = {:d}", dbx.Params{"u": uid, "m": m.cfg.Model, "d": m.cfg.Dim}))
	if err != nil {
		return e.InternalServerError("", err)
	}
	out["enabled"], out["total"], out["embedded"] = true, total, done
	out["model"], out["dim"] = m.cfg.Model, m.cfg.Dim
	return e.JSON(http.StatusOK, out)
}
