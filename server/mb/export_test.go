package mb

import "time"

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
