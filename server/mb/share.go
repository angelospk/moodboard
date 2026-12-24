package mb

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/filesystem"
)

// Public boards. When a project has "public" on, anyone with /s/<project id> reads that one project:
// name, description, its inspirations (without owner fields; notes, regions, tags/level and sources as
// the owner chose), the saved layout, and the images through a project-scoped route. The owner sets
// the flags through the normal projects API. Nothing here writes.

const shareThumb = "480x0"

func bindShare(se *core.ServeEvent) {
	se.Router.GET("/api/mb/public/{project}", handlePublicBoard)
	se.Router.GET("/api/mb/public/{project}/files/{id}", handlePublicFile)
	se.Router.GET("/api/mb/public/{project}/files/{id}/src", handlePublicSrc)
	se.Router.GET("/api/mb/public/{project}/src", handlePublicBoardSrc)
}

// publicProject returns the project when it exists and is public; nil otherwise.
func publicProject(app core.App, id string) *core.Record {
	p, err := app.FindRecordById("projects", id)
	if err != nil || !p.GetBool("public") {
		return nil
	}
	return p
}

func publicNotFound(e *core.RequestEvent) error {
	return e.NotFoundError(tr(e.Request, "Το board δεν είναι δημόσιο.", "The board is not public."), nil)
}

func handlePublicBoard(e *core.RequestEvent) error {
	p := publicProject(e.App, e.Request.PathValue("project"))
	if p == nil {
		return publicNotFound(e)
	}
	owner := p.GetString("user_id")
	hideNotes, hideRegions, hideTags, showSources := p.GetBool("share_hide_notes"), p.GetBool("share_hide_regions"),
		p.GetBool("share_hide_tags"), p.GetBool("share_show_sources")

	rows, err := e.App.FindRecordsByFilter("inspirations", "project_id = {:p} && user_id = {:u}", "-created_at", 0, 0,
		dbx.Params{"p": p.Id, "u": owner})
	if err != nil {
		return e.InternalServerError("", err)
	}
	items := make([]map[string]any, 0, len(rows))
	lv := levelNames(e.App, owner)
	nodes := map[string]bool{} // layout keys that may show: this board's cards and shown tags
	for _, r := range rows {
		item := map[string]any{
			"id": r.Id,
			// Not the stored file name: with the public image bucket it is the key to the original.
			"image":      r.Id,
			"crop":       r.Get("crop"),
			"note":       "",
			"tags":       []string{},
			"level":      "",
			"regions":    []any{},
			"created_at": r.GetDateTime("created_at"),
			"updated_at": r.GetDateTime("updated_at"),
			// The picture's version (a hash, no file name or crop): image URLs carry it, so the
			// Worker can answer a cached copy without asking this server first.
			"ver": publicVersionOf(r),
		}
		nodes["i:"+r.Id] = true
		if !hideNotes {
			item["note"] = r.GetString("note")
		}
		if !hideRegions {
			item["regions"] = r.Get("regions")
		}
		// The served file is already the crop (see crop_share.go): no crop for the client to apply,
		// and regions in fractions of the crop.
		// A cropped image shows no source: the source page has the whole original, with what was cut out.
		if c := cropOf(r); c != nil {
			item["crop"] = nil
			if !hideRegions {
				item["regions"] = regionsInCrop(r.Get("regions"), c)
			}
		} else if showSources {
			item["source_url"], item["source_title"] = r.GetString("source_url"), r.GetString("source_title")
		}
		if !hideTags {
			tags := stringList(r.Get("tags"))
			item["tags"], item["level"] = tags, lv[r.GetString("level")]
			for _, t := range tags {
				nodes["t:"+t] = true
			}
		}
		items = append(items, item)
	}
	pos, err := e.App.FindRecordsByFilter("map_positions", "user_id = {:u} && scope = {:s}", "", 0, 0,
		dbx.Params{"u": owner, "s": p.Id})
	if err != nil {
		return e.InternalServerError("", err)
	}
	positions := make(map[string]map[string]float64, len(pos))
	for _, r := range pos {
		if nodes[r.GetString("node_key")] {
			positions[r.GetString("node_key")] = map[string]float64{"x": r.GetFloat("x"), "y": r.GetFloat("y")}
		}
	}
	prepareClean(e.App, rows)
	e.Response.Header().Set("Cache-Control", "no-store")
	return e.JSON(http.StatusOK, map[string]any{
		"project":      map[string]any{"name": p.GetString("name"), "description": p.GetString("description")},
		"inspirations": items,
		"positions":    positions,
	})
}

// publicImage returns the inspiration of the request's public board that has an image; nil otherwise.
func publicImage(e *core.RequestEvent) *core.Record {
	p := publicProject(e.App, e.Request.PathValue("project"))
	if p == nil {
		return nil
	}
	r, err := e.App.FindRecordById("inspirations", e.Request.PathValue("id"))
	if err != nil || r.GetString("project_id") != p.Id || r.GetString("user_id") != p.GetString("user_id") || r.GetString("image") == "" {
		return nil
	}
	return r
}

// resolveSecret is the shared secret of the Cloudflare Worker (env MB_RESOLVE_SECRET); empty = off.
var resolveSecret atomic.Value

// EnableResolver turns the storage-key route on with this secret ("" turns it off).
func EnableResolver(secret string) { resolveSecret.Store(secret) }

// publicVersionOf names the picture a visitor gets for this record: it changes when the file or the
// crop changes, and not otherwise. The Worker keys its cache on it (and asks again on every request),
// so a copy stored before a crop can never answer after it.
func publicVersionOf(r *core.Record) string {
	crop := ""
	if c := cropOf(r); c != nil {
		f := func(v float64) string { return strconv.FormatFloat(v, 'g', -1, 64) }
		crop = f(c.X) + "," + f(c.Y) + "," + f(c.W) + "," + f(c.H)
	}
	// "v2": answers stored before the Worker stopped resizing originals from the bucket (it now gets
	// only clean copies, see handlePublicSrc) must not answer again.
	sum := sha256.Sum256([]byte("v2|" + r.GetString("image") + "|" + crop))
	return hex.EncodeToString(sum[:8])
}

// handlePublicSrc tells the Cloudflare Worker where the clean copies of an image of a public board are
// stored, so the Worker can resize them from the image bucket and the bytes never cross the home
// connection. It never names the original: it may hold GPS, camera data or text, and Cloudflare may
// pass a file through untransformed (a large animation). "key" is the clean copy of the whole image
// (metadata stripped, frames kept), "thumb" the re-encoded 480 px thumbnail, each only when it already
// exists ("" otherwise: the Worker then asks this server, and that first view makes the clean copy).
// Only a caller with the shared secret gets an answer: a visitor, a wrong secret, a secret in the URL
// and a server without a secret all get the plain 404. The board check runs on every call, so a board
// turned private stops here at once.
func handlePublicSrc(e *core.RequestEvent) error {
	if !resolverAllowed(e) {
		return publicNotFound(e)
	}
	r := publicImage(e)
	if r == nil {
		return publicNotFound(e)
	}
	e.Response.Header().Set("Cache-Control", "no-store")
	ks := keyStore{app: e.App}
	defer ks.close()
	src, err := ks.srcOf(r)
	if err != nil {
		// No filesystem is a passing failure: a 500 keeps the Worker from caching an answer without keys.
		return e.InternalServerError("", err)
	}
	return e.JSON(http.StatusOK, src)
}

// handlePublicBoardSrc is handlePublicSrc for every image of a public board in one call: the Worker asks
// once per board instead of once per image on a cold board (67 calls over the home connection before).
// Same secret, same board check, same rules per image (a cropped image names no bucket key).
func handlePublicBoardSrc(e *core.RequestEvent) error {
	if !resolverAllowed(e) {
		return publicNotFound(e)
	}
	p := publicProject(e.App, e.Request.PathValue("project"))
	if p == nil {
		return publicNotFound(e)
	}
	rows, err := e.App.FindRecordsByFilter("inspirations", "project_id = {:p} && user_id = {:u} && image != ''", "", 0, 0,
		dbx.Params{"p": p.Id, "u": p.GetString("user_id")})
	if err != nil {
		return e.InternalServerError("", err)
	}
	e.Response.Header().Set("Cache-Control", "no-store")
	ks := keyStore{app: e.App}
	defer ks.close()
	out := make(map[string]map[string]string, len(rows))
	for _, r := range rows {
		src, err := ks.srcOf(r)
		if err != nil {
			return e.InternalServerError("", err)
		}
		out[r.Id] = src
	}
	return e.JSON(http.StatusOK, out)
}

// resolverAllowed: only a caller with the shared secret, in the header, while the resolver is on.
func resolverAllowed(e *core.RequestEvent) bool {
	secret, _ := resolveSecret.Load().(string)
	got := e.Request.Header.Get("X-MB-Resolve")
	return secret != "" && subtle.ConstantTimeCompare([]byte(got), []byte(secret)) == 1
}

// keyStore checks which clean copies exist, opening the filesystem at most once and only when a key is
// not yet in knownKeys.
type keyStore struct {
	app  core.App
	fsys *filesystem.System
}

func (ks *keyStore) close() {
	if ks.fsys != nil {
		ks.fsys.Close()
	}
}

func (ks *keyStore) exists(k string) (bool, error) {
	if knownFresh(k) {
		return true, nil
	}
	if ks.fsys == nil {
		sys, err := ks.app.NewFilesystem()
		if err != nil {
			return false, err
		}
		ks.fsys = sys
	}
	ok, _ := ks.fsys.Exists(k)
	if ok {
		markKnownKey(k)
	}
	return ok, nil
}

// srcOf is the resolver answer for one image: {key, thumb, ver}.
func (ks *keyStore) srcOf(r *core.Record) (map[string]string, error) {
	ver := publicVersionOf(r)
	if cropOf(r) != nil {
		// The bucket holds copies of the whole image: the Worker must ask for the cropped file instead.
		return map[string]string{"key": "", "thumb": "", "ver": ver}, nil
	}
	key, thumb := cropKeyOf(r, fullCrop), thumbKeyOf(r)
	if ok, err := ks.exists(key); err != nil {
		return nil, err
	} else if !ok {
		key = ""
	}
	if ok, err := ks.exists(thumb); err != nil {
		return nil, err
	} else if !ok {
		thumb = "" // making one here would wait for the decode slot
	}
	return map[string]string{"key": key, "thumb": thumb, "ver": ver}, nil
}

// knownKeys holds the storage keys of clean copies and thumbnails seen to exist, with the time they
// were last confirmed. Such a file stays while its record lives (pruneCrops keeps the clean copy, a
// new upload gets a new name, and a deleted record fails the board check first), so the resolver,
// asked on every image request, checks storage only once per file per TTL instead of twice per request.
var knownKeys sync.Map

// knownKeyTTL bounds how long a cached key is trusted without checking storage again, so a file
// removed from the bucket outside the app heals instead of failing forever.
const knownKeyTTL = 10 * time.Minute

func markKnownKey(k string) { knownKeys.Store(k, time.Now()) }

func knownFresh(k string) bool {
	v, ok := knownKeys.Load(k)
	if !ok {
		return false
	}
	t, ok := v.(time.Time)
	if !ok || time.Since(t) > knownKeyTTL {
		knownKeys.Delete(k)
		return false
	}
	return true
}

// cleaning holds the records whose clean copy a background job is making now.
var cleaning sync.Map

// cleanOne makes the record's missing clean copy and reports whether it made one. A cropped image needs
// none: only its crop leaves the server, and the first view makes that.
func cleanOne(app core.App, fsys *filesystem.System, r *core.Record, stop <-chan struct{}) bool {
	key := cropKeyOf(r, fullCrop)
	if cropOf(r) != nil || r.GetString("image") == "" {
		return false
	}
	if knownFresh(key) {
		return false
	}
	if _, busy := cleaning.LoadOrStore(r.Id, true); busy {
		return false
	}
	defer cleaning.Delete(r.Id)
	if ok, _ := fsys.Exists(key); ok {
		markKnownKey(key)
		return false
	}
	k, err := ensureClean(app, fsys, r, stop)
	if err != nil {
		app.Logger().Warn("clean copy failed", "record", r.Id, "error", err)
		return false
	}
	if k == "" {
		return false
	}
	markKnownKey(k)
	return true
}

// prepareClean makes the missing clean copies of a public board's images in the background, when a
// visitor opens the board: the Worker then resizes every size from the bucket, and the original never
// streams through the home connection (a 10 MB PNG took 25 s).
func prepareClean(app core.App, rows []*core.Record) {
	var todo []*core.Record
	for _, r := range rows {
		if !knownFresh(cropKeyOf(r, fullCrop)) && cropOf(r) == nil && r.GetString("image") != "" {
			todo = append(todo, r)
		}
	}
	if len(todo) == 0 {
		return
	}
	stop := appStop(app)
	startJob(stop, func() {
		fsys, err := app.NewFilesystem()
		if err != nil {
			return
		}
		defer fsys.Close()
		for _, r := range todo {
			select {
			case <-stop:
				return
			default:
			}
			cleanOne(app, fsys, r, stop)
		}
	})
}

// BackfillClean makes the missing clean copies of every image on a public board, with a pause after each
// one it makes, until stop is closed. It returns how many it made. It runs once at start.
func BackfillClean(app core.App, pause time.Duration, stop <-chan struct{}) int {
	projects, err := app.FindRecordsByFilter("projects", "public = true", "", 0, 0)
	if err != nil {
		app.Logger().Warn("clean copy backfill: list failed", "error", err)
		return 0
	}
	fsys, err := app.NewFilesystem()
	if err != nil {
		app.Logger().Warn("clean copy backfill: filesystem failed", "error", err)
		return 0
	}
	defer fsys.Close()
	made := 0
	for _, p := range projects {
		rows, err := app.FindRecordsByFilter("inspirations", "project_id = {:p} && user_id = {:u} && image != ''", "", 0, 0,
			dbx.Params{"p": p.Id, "u": p.GetString("user_id")})
		if err != nil {
			continue
		}
		for _, r := range rows {
			select {
			case <-stop:
				return made
			default:
			}
			if !cleanOne(app, fsys, r, stop) {
				continue
			}
			made++
			select {
			case <-stop:
				return made
			case <-time.After(pause):
			}
		}
	}
	return made
}

// handlePublicFile serves one image of a public board (?w=480 or ?thumb=480x0 for the card thumbnail).
func handlePublicFile(e *core.RequestEvent) error {
	r := publicImage(e)
	if r == nil {
		return publicNotFound(e)
	}
	fsys, err := e.App.NewFilesystem()
	if err != nil {
		return e.InternalServerError("", err)
	}
	defer fsys.Close()
	name := r.GetString("image")
	key := r.BaseFilesPath() + "/" + name
	// The download name is neutral: the stored name is the key to the original in the image bucket.
	download := "image" + path.Ext(name)
	// ?w=480 is the Worker's card size (same URL convention as the private images); ?thumb=480x0 the old one.
	q := e.Request.URL.Query()
	isThumb := q.Get("thumb") == shareThumb || q.Get("w") == "480"
	if c := cropOf(r); c != nil {
		// Only the crop leaves the server; with no cropped copy, nothing does (fail closed).
		k, err := ensureCrop(e.App, fsys, r, c, isThumb, e.Request.Context().Done())
		if err != nil || k == "" {
			return publicNotFound(e)
		}
		e.Response.Header().Set("Cache-Control", "private, max-age=60")
		e.Response.Header().Del("X-Frame-Options")
		if err := fsys.Serve(e.Response, e.Request, k, "image"+path.Ext(k)); err != nil {
			return publicNotFound(e)
		}
		return nil
	}
	if isThumb {
		thumb := thumbKeyOf(r)
		if knownFresh(thumb) {
			if ok, _ := fsys.Exists(thumb); ok {
				key = thumb
			} else {
				knownKeys.Delete(thumb)
			}
		}
		if key != thumb {
			if created, err := ensureThumbFS(fsys, r, e.Request.Context().Done()); err == nil && (created || knownFresh(thumb)) {
				key = thumb
			}
		}
	}
	// Browsers may reuse the file for 1 minute without asking, so turning the board private stops
	// it within a minute (the Cloudflare Worker in worker/ keeps the same 1 minute). The board JSON stays no-store and stops at once.
	e.Response.Header().Set("Cache-Control", "private, max-age=60")
	e.Response.Header().Del("X-Frame-Options")
	// An original image (not the re-encoded thumbnail) may hold GPS, camera data, text or a second
	// picture. Only its clean copy leaves the server, never the file as it is. No copy, no image (fail closed).
	if key == r.BaseFilesPath()+"/"+r.GetString("image") {
		k, err := ensureClean(e.App, fsys, r, e.Request.Context().Done())
		if err != nil || k == "" {
			return publicNotFound(e)
		}
		key = k
		if ext := strings.ToLower(path.Ext(name)); ext != ".webp" && ext != ".gif" {
			download = "image" + path.Ext(k) // JPEG and PNG keep their type, other formats become PNG
		}
	}
	if err := fsys.Serve(e.Response, e.Request, key, download); err != nil {
		return publicNotFound(e)
	}
	return nil
}

// cleanSlots limits how many originals are read into memory to be cleaned at once (up to 10 MB each).
var cleanSlots = make(chan struct{}, 2)

// ensureClean makes the clean copy of the whole image if it is missing, and returns its key ("" when
// done is closed first). A JPEG, PNG, WebP or GIF keeps its bytes without the metadata (an animation
// keeps its frames); any other format (AVIF) is decoded and encoded again. The copy is stored once,
// next to the crops, and the resolver hands it to the Worker.
func ensureClean(app core.App, fsys *filesystem.System, r *core.Record, done <-chan struct{}) (string, error) {
	key := cropKeyOf(r, fullCrop)
	if ok, _ := fsys.Exists(key); ok {
		return key, nil
	}
	rd, err := fsys.GetReader(r.BaseFilesPath() + "/" + r.GetString("image"))
	if err != nil {
		return "", err
	}
	head := make([]byte, 12)
	n, err := io.ReadFull(rd, head)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		rd.Close()
		return "", err
	}
	if !IsStrippable(head[:n]) {
		rd.Close() // ensureCrop reads the file again, after it waits for the decode slot
		return ensureCrop(app, fsys, r, fullCrop, false, done)
	}
	defer rd.Close()
	select {
	case cleanSlots <- struct{}{}:
		defer func() { <-cleanSlots }()
	case <-done:
		return "", nil
	}
	clean, err := StripImageMeta(io.MultiReader(bytes.NewReader(head[:n]), rd))
	if err != nil {
		return "", err // never store a half-cleaned original
	}
	body, err := io.ReadAll(clean)
	if err != nil {
		return "", err
	}
	if err := fsys.Upload(body, key); err != nil {
		return "", err
	}
	return key, nil
}
