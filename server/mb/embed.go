package mb

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/filesystem"
)

// EmbedConfig is the setup of the image embedder (Gemini embedContent). The key stays on the server.
type EmbedConfig struct {
	Key        string
	Model      string        // default gemini-embedding-2
	BaseURL    string        // default https://generativelanguage.googleapis.com
	Dim        int           // vector length; default 768. A different value re-embeds every image.
	DailyLimit int           // image embeds per user per UTC day; default 5000
	QueryLimit int           // search queries per user per UTC day; default 300
	Pause      time.Duration // wait after each image; default 100ms
	RetryDelay time.Duration // wait before the single retry; default 5s
}

const (
	embedWorkers    = 3
	queryCacheMax   = 256
	queryCacheTTL   = time.Hour
	embedQueueDepth = 128
)

type qCacheEntry struct {
	vec []float32
	at  time.Time
}

// newAIHTTPClient builds a pooled HTTP/2 client so consecutive Gemini calls reuse TLS sessions.
func newAIHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   15 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          16,
			MaxIdleConnsPerHost:   8,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ExpectContinueTimeout: time.Second,
		},
	}
}

// Embedder computes one embedding per image of every user who switched on users.embed_enabled, and
// embeds search queries. Work runs in a small pool of background workers. The database says what is
// missing (a row with no vector, or made by another model or dimension), so a restart, a changed
// config or a new consent only needs a Backfill; nothing is kept in the queue that matters.
type Embedder struct {
	app     core.App
	cfg     EmbedConfig
	client  *http.Client
	queue   chan string
	stop    chan struct{}
	ctx     context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
	workers sync.WaitGroup
	enqWg   sync.WaitGroup

	lifeMu  sync.Mutex
	stopped bool

	qMu     sync.Mutex
	inQueue map[string]struct{} // queued OR currently being processed (prevents concurrent duplicate embeds)
	requeue map[string]struct{} // file replaced while already in-flight: re-enqueue once current run ends

	mu      sync.Mutex
	used    map[string]int // "<kind>|<user id>|<UTC date>" -> calls today
	lastDay string
	qcache  map[string]qCacheEntry
}

// embedders lets the routes and MCP tools find the embedder of their app.
var embedders sync.Map // core.App -> *Embedder

func embedderOf(app core.App) *Embedder {
	e, _ := embedders.Load(app)
	m, _ := e.(*Embedder)
	return m
}

var errEmbedSkip = errors.New("image not embedded") // unsupported type: not worth a warning

// EnableEmbeddings binds the embedder to new images, to the consent switch and to the server start.
// Call it from `serve` only.
func EnableEmbeddings(app core.App, cfg EmbedConfig) *Embedder {
	if cfg.Model == "" {
		cfg.Model = "gemini-embedding-2"
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://generativelanguage.googleapis.com"
	}
	if cfg.Dim == 0 {
		cfg.Dim = 768
	}
	if cfg.DailyLimit == 0 {
		cfg.DailyLimit = 5000
	}
	if cfg.QueryLimit == 0 {
		cfg.QueryLimit = 300
	}
	if cfg.Pause == 0 {
		cfg.Pause = 100 * time.Millisecond
	}
	if cfg.RetryDelay == 0 {
		cfg.RetryDelay = 5 * time.Second
	}
	ctx, cancel := context.WithCancel(context.Background())
	m := &Embedder{
		app:     app,
		cfg:     cfg,
		client:  newAIHTTPClient(60 * time.Second),
		queue:   make(chan string, embedQueueDepth),
		stop:    make(chan struct{}),
		ctx:     ctx,
		cancel:  cancel,
		inQueue: map[string]struct{}{},
		requeue: map[string]struct{}{},
		used:    map[string]int{},
		qcache:  map[string]qCacheEntry{},
	}
	m.workers.Add(embedWorkers)
	for i := 0; i < embedWorkers; i++ {
		go func() {
			defer m.workers.Done()
			for id := range m.queue {
				m.drain(id, m.process)
				m.wg.Done()
			}
		}()
	}
	embedders.Store(app, m)

	app.OnRecordAfterCreateSuccess("inspirations").BindFunc(func(e *core.RecordEvent) error {
		if m.consents(e.Record.GetString("user_id")) {
			m.enqueue(e.Record.Id, false)
		}
		return e.Next()
	})
	app.OnRecordAfterUpdateSuccess("inspirations").BindFunc(func(e *core.RecordEvent) error {
		// Only a replaced file or a new crop needs a new vector; every other edit (and the colors save) does not.
		o := e.Record.Original()
		if (e.Record.GetString("image") != o.GetString("image") || basisOf(e.Record) != basisOf(o)) && m.consents(e.Record.GetString("user_id")) {
			m.enqueue(e.Record.Id, true)
		}
		return e.Next()
	})
	app.OnRecordAfterUpdateSuccess("users").BindFunc(func(e *core.RecordEvent) error {
		if e.Record.GetBool("embed_enabled") && !e.Record.Original().GetBool("embed_enabled") {
			m.addJob(m.Backfill)
		}
		return e.Next()
	})
	app.OnServe().BindFunc(func(se *core.ServeEvent) error {
		m.addJob(m.Backfill)
		return se.Next()
	})
	app.Cron().MustAdd("mbEmbedBackfill", "7 * * * *", func() { m.addJob(m.Backfill) })
	app.OnTerminate().BindFunc(func(e *core.TerminateEvent) error {
		m.lifeMu.Lock()
		first := !m.stopped
		if first {
			m.stopped = true
			m.cancel()
			close(m.stop)
		}
		m.lifeMu.Unlock()
		if first {
			m.enqWg.Wait()
			close(m.queue)
		}
		m.workers.Wait()
		m.wg.Wait()
		return e.Next()
	})
	return m
}

// addJob starts a tracked background job unless the embedder is stopping.
func (m *Embedder) addJob(f func()) {
	m.lifeMu.Lock()
	if m.stopped {
		m.lifeMu.Unlock()
		return
	}
	m.wg.Add(1)
	m.lifeMu.Unlock()
	go func() {
		defer m.wg.Done()
		f()
	}()
}

// Wait blocks until the queue and the running backfills are done (tests).
func (m *Embedder) Wait() { m.wg.Wait() }

func (m *Embedder) consents(uid string) bool {
	u, err := m.app.FindRecordById("users", uid)
	return err == nil && u.GetBool("embed_enabled")
}

func (m *Embedder) markQueued(id string, forceRequeue bool) bool {
	m.qMu.Lock()
	defer m.qMu.Unlock()
	if _, ok := m.inQueue[id]; ok {
		if forceRequeue {
			m.requeue[id] = struct{}{}
		}
		return false
	}
	m.inQueue[id] = struct{}{}
	return true
}

// drain processes id, then again while a newer file or crop arrived during the run. The id stays
// marked as queued the whole time, so the deferred run cannot be lost to a full queue.
func (m *Embedder) drain(id string, process func(string)) {
	for {
		process(id)
		m.qMu.Lock()
		_, again := m.requeue[id]
		delete(m.requeue, id)
		if !again {
			delete(m.inQueue, id)
		}
		m.qMu.Unlock()
		if !again {
			return
		}
		select {
		case <-m.stop:
			m.unmarkQueued(id) // the next Backfill finds it
			return
		default:
		}
	}
}

func (m *Embedder) unmarkQueued(id string) {
	m.qMu.Lock()
	delete(m.inQueue, id)
	m.qMu.Unlock()
}

func (m *Embedder) enqueue(id string, forceRequeue bool) {
	if !m.markQueued(id, forceRequeue) {
		return
	}
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()
	if m.stopped {
		m.unmarkQueued(id)
		return
	}
	m.wg.Add(1)
	select {
	case m.queue <- id:
	default: // full: the next Backfill finds it
		m.unmarkQueued(id)
		m.wg.Done()
	}
}

// enqueueWait waits for room in the queue. It reports false when the server is stopping.
func (m *Embedder) enqueueWait(id string) bool {
	if !m.markQueued(id, false) {
		return true
	}
	m.lifeMu.Lock()
	if m.stopped {
		m.lifeMu.Unlock()
		m.unmarkQueued(id)
		return false
	}
	m.wg.Add(1)
	m.enqWg.Add(1)
	m.lifeMu.Unlock()
	defer m.enqWg.Done()
	select {
	case m.queue <- id:
		return true
	case <-m.stop:
		m.unmarkQueued(id)
		m.wg.Done()
		return false
	}
}

func (m *Embedder) day(kind, uid string) string {
	return kind + "|" + uid + "|" + time.Now().UTC().Format("2006-01-02")
}

func (m *Embedder) hasBudget(kind, uid string, limit int) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.used[m.day(kind, uid)] < limit
}

func (m *Embedder) take(kind, uid string, limit int) bool {
	today := time.Now().UTC().Format("2006-01-02")
	k := kind + "|" + uid + "|" + today
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lastDay != today {
		suffix := "|" + today
		for key := range m.used {
			if !strings.HasSuffix(key, suffix) {
				delete(m.used, key)
			}
		}
		m.lastDay = today
	}
	if m.used[k] >= limit {
		return false
	}
	m.used[k]++
	return true
}

// needs reports whether the image has no vector that matches the current model, dimension and file.
func (m *Embedder) needs(r *core.Record) bool {
	f, err := m.app.FindFirstRecordByData("image_features", "inspiration_id", r.Id)
	return err != nil || f.GetString("vec") == "" || f.GetString("model") != m.cfg.Model ||
		f.GetInt("dim") != m.cfg.Dim || f.GetString("image") != r.GetString("image") || f.GetString("basis") != basisOf(r)
}

// Backfill queues every image of every consenting user that lacks a current vector, and returns when
// all are queued (Wait waits for the work). It stops early when a user's daily budget is spent: the
// next hourly run continues.
func (m *Embedder) Backfill() {
	m.lifeMu.Lock()
	stopped := m.stopped
	m.lifeMu.Unlock()
	if stopped {
		return
	}
	users, err := m.app.FindRecordsByFilter("users", "embed_enabled = true", "", 0, 0)
	if err != nil {
		m.app.Logger().Warn("embed backfill: list users failed", "error", err)
		return
	}
	for _, u := range users {
		if !m.hasBudget("img", u.Id, m.cfg.DailyLimit) {
			continue
		}
		// One SQL LEFT JOIN finds only missing, stale or cropped rows instead of loading every row.
		var rows []struct {
			Id    string `db:"id"`
			Crop  string `db:"crop"`
			Basis string `db:"basis"`
			Stale int    `db:"stale"`
		}
		err := m.app.DB().NewQuery(`SELECT i.id AS id, COALESCE(i.crop, '') AS crop, COALESCE(f.basis, '') AS basis,
			CASE WHEN f.id IS NULL OR f.vec = '' OR f.model != {:m} OR f.dim != {:d} OR f.image != i.image THEN 1 ELSE 0 END AS stale
			FROM inspirations i
			LEFT JOIN image_features f ON f.inspiration_id = i.id
			WHERE i.user_id = {:u} AND i.image != ''
			  AND (f.id IS NULL OR f.vec = '' OR f.model != {:m} OR f.dim != {:d} OR f.image != i.image OR COALESCE(f.basis, '') != {:b0} OR COALESCE(i.crop, '') != '')
			ORDER BY i.created_at DESC`).
			Bind(dbx.Params{"u": u.Id, "m": m.cfg.Model, "d": m.cfg.Dim, "b0": viewBasis + "|"}).All(&rows)
		if err != nil {
			m.app.Logger().Warn("embed backfill: list images failed", "error", err)
			continue
		}
		for _, row := range rows {
			if row.Stale == 0 && row.Basis == basisOfCrop(row.Crop) {
				continue
			}
			if !m.hasBudget("img", u.Id, m.cfg.DailyLimit) {
				break
			}
			if !m.enqueueWait(row.Id) {
				return
			}
		}
	}
}

func (m *Embedder) process(id string) {
	err := m.embedOne(id)
	if err != nil && !errors.Is(err, errEmbedSkip) {
		m.app.Logger().Warn("embedding skipped", "inspiration", id, "error", err.Error())
		return
	}
	if err == nil {
		select {
		case <-m.stop:
		case <-time.After(m.cfg.Pause):
		}
	}
}

func (m *Embedder) embedOne(id string) error {
	select {
	case <-m.stop:
		return nil // the server is stopping: the next start finds the rest
	default:
	}
	r, err := m.app.FindRecordById("inspirations", id)
	if err != nil {
		return nil // deleted while it waited
	}
	uid, name := r.GetString("user_id"), r.GetString("image")
	if !m.consents(uid) || name == "" || !m.needs(r) {
		return nil
	}
	raw, err := m.readThumbBytes(r)
	if err != nil {
		return err
	}
	basis := basisOf(r)
	img, err := viewOfBytes(raw, r)
	if err != nil {
		return err
	}
	// Reading the thumbnail can wait for the shared slot: ask for the consent again just before the upload.
	if !m.consents(uid) {
		return nil
	}
	if !m.take("img", uid, m.cfg.DailyLimit) {
		return errAILimit
	}
	vec, err := m.embed(m.ctx, []any{
		map[string]any{"text": "title: none | text: "},
		map[string]any{"inline_data": map[string]any{"mime_type": img.mime, "data": img.b64}},
	})
	if err != nil {
		return err
	}
	// The user may have switched it off, deleted the image or replaced the file while we waited.
	if r, err = m.app.FindRecordById("inspirations", id); err != nil || r.GetString("image") != name || basisOf(r) != basis || !m.consents(uid) {
		return nil // a new crop queued the image again
	}
	featMu.Lock()
	defer featMu.Unlock()
	f, err := featuresRow(m.app, r)
	if err != nil {
		return err
	}
	if f.GetString("image") != name { // a replaced file: the old hash belongs to the old picture
		f.Set("phash", "")
	}
	f.Set("image", name)
	f.Set("basis", basis)
	f.Set("vec", encodeVec(vec))
	f.Set("model", m.cfg.Model)
	f.Set("dim", len(vec))
	f.IgnoreUnchangedFields(true)
	return m.app.Save(f)
}

// readThumbBytes reads the 480 px thumbnail bytes (making it first if missing).
func (m *Embedder) readThumbBytes(r *core.Record) ([]byte, error) {
	fsys, err := m.app.NewFilesystem()
	if err != nil {
		return nil, err
	}
	defer fsys.Close()
	return thumbBytesFS(fsys, r, m.stop)
}

// thumbBytesFS reads the record's 480 px thumbnail bytes using an already-opened filesystem.
// It tries a direct read first (1 R2 GET when present), falling back to ensureThumbFS if missing.
func thumbBytesFS(fsys *filesystem.System, r *core.Record, done <-chan struct{}) ([]byte, error) {
	key := thumbKeyOf(r)
	rd, err := fsys.GetReader(key)
	if err != nil {
		if _, err := ensureThumbFS(fsys, r, done); err != nil {
			return nil, err
		}
		rd, err = fsys.GetReader(key)
		if err != nil {
			return nil, err
		}
	}
	defer rd.Close()
	b, err := io.ReadAll(io.LimitReader(rd, suggestMaxBytes+1))
	if err != nil || len(b) > suggestMaxBytes {
		return nil, errors.New("thumbnail unreadable or too large")
	}
	mt := http.DetectContentType(b)
	if mt != "image/png" && mt != "image/jpeg" && mt != "image/webp" {
		return nil, fmt.Errorf("%w: type %s not sent to the model", errEmbedSkip, mt)
	}
	return b, nil
}

// thumbImage reads the record's 480 px thumbnail (making it first) for a model call. A type the
// models do not read gives errEmbedSkip.
func thumbImage(app core.App, r *core.Record, done <-chan struct{}) (aiImage, error) {
	fsys, err := app.NewFilesystem()
	if err != nil {
		return aiImage{}, err
	}
	defer fsys.Close()
	b, err := thumbBytesFS(fsys, r, done)
	if err != nil {
		return aiImage{}, err
	}
	img, err := newAIImage(b)
	if err != nil {
		return aiImage{}, fmt.Errorf("%w: %v", errEmbedSkip, err)
	}
	return img, nil
}

// EmbedQuery embeds a search text, returning a cached vector for repeated queries of the same user.
// A cache miss counts one call against the user's daily query budget.
func (m *Embedder) EmbedQuery(uid, q string) ([]float32, error) {
	return m.EmbedQueryContext(context.Background(), uid, q)
}

// EmbedQueryContext is EmbedQuery bound to ctx.
func (m *Embedder) EmbedQueryContext(ctx context.Context, uid, q string) ([]float32, error) {
	ck := uid + "|" + m.cfg.Model + "|" + fmt.Sprintf("%d", m.cfg.Dim) + "|" + strings.ToLower(strings.TrimSpace(q))
	now := time.Now()
	m.mu.Lock()
	if ent, ok := m.qcache[ck]; ok && now.Sub(ent.at) < queryCacheTTL {
		m.mu.Unlock()
		return ent.vec, nil
	}
	m.mu.Unlock()

	if !m.take("query", uid, m.cfg.QueryLimit) {
		return nil, errAILimit
	}
	vec, err := m.embed(ctx, []any{map[string]any{"text": "task: search result | query: " + q}})
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	if len(m.qcache) >= queryCacheMax {
		var oldestKey string
		oldestAt := now
		for k, v := range m.qcache {
			if oldestKey == "" || v.at.Before(oldestAt) {
				oldestKey, oldestAt = k, v.at
			}
		}
		delete(m.qcache, oldestKey)
	}
	m.qcache[ck] = qCacheEntry{vec: vec, at: now}
	m.mu.Unlock()
	return vec, nil
}

// embed sends one Content with the given parts (a single image or text, never several: Gemini would
// merge them into one vector) and returns the normalized vector.
func (m *Embedder) embed(ctx context.Context, parts []any) ([]float32, error) {
	body, _ := json.Marshal(map[string]any{
		"content":              map[string]any{"parts": parts},
		"outputDimensionality": m.cfg.Dim,
	})
	url := strings.TrimRight(m.cfg.BaseURL, "/") + "/v1beta/models/" + m.cfg.Model + ":embedContent"
	out, err := geminiPostRetry(ctx, m.client, m.cfg.Key, url, body, m.cfg.RetryDelay)
	if err != nil {
		return nil, err
	}
	var resp struct {
		Embedding  struct{ Values []float64 }   `json:"embedding"`
		Embeddings []struct{ Values []float64 } `json:"embeddings"` // the SDK shape
	}
	if err := json.Unmarshal(out, &resp); err != nil {
		return nil, errors.New("answer is not JSON")
	}
	vals := resp.Embedding.Values
	if len(vals) == 0 && len(resp.Embeddings) > 0 {
		vals = resp.Embeddings[0].Values
	}
	if len(vals) != m.cfg.Dim {
		return nil, fmt.Errorf("model returned %d numbers, want %d", len(vals), m.cfg.Dim)
	}
	return normalize(vals), nil
}

// normalize scales to unit length, so a dot product is the cosine similarity.
func normalize(v []float64) []float32 {
	var n float64
	for _, x := range v {
		n += x * x
	}
	n = math.Sqrt(n)
	out := make([]float32, len(v))
	if n == 0 {
		return out
	}
	inv := 1 / n
	for i, x := range v {
		out[i] = float32(x * inv)
	}
	return out
}

func encodeVec(v []float32) string {
	b := make([]byte, 4*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint32(b[4*i:], math.Float32bits(x))
	}
	return base64.StdEncoding.EncodeToString(b)
}

func decodeVec(s string) []float32 {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(b)%4 != 0 || len(b) == 0 {
		return nil
	}
	v := make([]float32, len(b)/4)
	for i := range v {
		v[i] = math.Float32frombits(binary.LittleEndian.Uint32(b[4*i:]))
	}
	return v
}
