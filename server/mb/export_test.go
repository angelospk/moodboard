package mb

import (
	"time"

	"github.com/pocketbase/pocketbase/core"
)

// CleanupOAuth exposes the hourly cleanup to the tests.
var CleanupOAuth = cleanupOAuth

// Hamming exposes the hash distance to the tests.
var Hamming = hamming

// TrimFrame exposes the screenshot frame trim to the tests.
var TrimFrame = trimFrame

// WaitThumbs waits for the background thumbnails of uploads.
var WaitThumbs = thumbJobs.Wait

// HoldThumbSlot takes the shared thumbnail slot until the returned func is called.
func HoldThumbSlot() func() {
	thumbSlot <- struct{}{}
	return func() { <-thumbSlot }
}

// SetStoreLimit sets the storage limit in bytes and forgets the cached size.
func SetStoreLimit(n int64) {
	storeMu.Lock()
	defer storeMu.Unlock()
	maxStoreBytes = n
	storeAt = time.Time{}
}

// SetIndexBuildHook runs fn after the index query and before the index is cached (nil = none).
func SetIndexBuildHook(fn func()) { idxBuildHook = fn }

// SetMaxCropPixels sets the largest image (in pixels) a public crop may decode; it returns the old value.
func SetMaxCropPixels(n int) int {
	old := maxCropPixels
	maxCropPixels = n
	return old
}

// OrientationOf and PolygonMeetsUnitSquare expose the crop helpers to the tests.
var (
	OrientationOf          = orientationOf
	PolygonMeetsUnitSquare = polygonMeetsUnitSquare
)

// ForgetKnownKeys empties the resolver's memory of stored files, for tests that remove one by hand.
func ForgetKnownKeys() { knownKeys.Clear() }

// EncodeVec exposes the vector encoding to the tests.
var EncodeVec = encodeVec

// UpsertIndexFeature applies one image_features row to the cached index, as the hook does.
var UpsertIndexFeature = upsertIndexFeature

// MoveInIndex applies a project move to the cached index only, as the inspirations hook does.
var MoveInIndex = updateIndexProject

// IndexShape builds a user's index from the database (not cached) and reports its dimension, its
// number of vectors and the capacity of its vector slab.
func IndexShape(app core.App, uid string) (dim, vecs, slabCap int, err error) {
	ix, err := buildUserIdx(app, uid)
	if err != nil {
		return 0, 0, 0, err
	}
	return ix.dim, len(ix.embIdx), cap(ix.vecs), nil
}

// WarmIndex builds and caches a user's index.
func WarmIndex(app core.App, uid string) error {
	_, err := userIdx(app, uid)
	return err
}

// CachedEntry reports whether the user's index is cached, whether it holds id, and id's project.
func CachedEntry(uid, id string) (cached, found bool, project string) {
	idxCache.RLock()
	ix := idxCache.m[uid]
	idxCache.RUnlock()
	if ix == nil {
		return false, false, ""
	}
	ix.mu.RLock()
	defer ix.mu.RUnlock()
	i, ok := ix.byID[id]
	if !ok {
		return true, false, ""
	}
	return true, true, ix.entries[i].project
}

// WaitOnSupersededBuild starts a caller of the user's index while a build is running, then has a
// change supersede that build. It returns what the caller got.
func WaitOnSupersededBuild(app core.App, uid string) (got bool, err error) {
	idxCache.Lock()
	b := &idxBuild{done: make(chan struct{}), gen: idxCache.gen[uid]}
	idxCache.building[uid] = b
	idxCache.Unlock()
	type res struct {
		ix  *userIndex
		err error
	}
	ch := make(chan res, 1)
	go func() {
		ix, err := userIdx(app, uid)
		ch <- res{ix, err}
	}()
	time.Sleep(50 * time.Millisecond) // let the caller start waiting on b
	dropIndex(uid)
	idxCache.Lock()
	b.superseded = true
	delete(idxCache.building, uid)
	idxCache.Unlock()
	close(b.done)
	r := <-ch
	return r.ix != nil, r.err
}
