package mb

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/pocketbase/pocketbase/apis"
	"github.com/pocketbase/pocketbase/core"
)

// Storage limit. The image bucket (Cloudflare R2) is free up to 10 GB. A new inspiration is refused
// once the stored files pass maxStoreBytes, so the free tier cannot be crossed by accident. The
// size comes from one listing of the bucket, kept for storeTTL. From storeRefreshAt on, a listing
// runs in the background so a warm cache rarely expires and uploads do not wait. A cold or expired
// size waits for a listing; concurrent callers share one listing.
const (
	storeTTL         = 10 * time.Minute
	storeRefreshAt   = 8 * time.Minute
	storeListTimeout = 20 * time.Second
)

var (
	storeMu       sync.Mutex
	maxStoreBytes int64 = 8 << 30
	storeBytes    int64
	storeAt       time.Time
	storeCur      *storeFlight
	listStoreSize = listBucketSize // replaced in tests
)

// storeFlight is one bucket listing that every caller in the meantime waits on.
type storeFlight struct {
	done  chan struct{}
	total int64
	err   error
}

func listBucketSize(app core.App) (int64, error) {
	fsys, err := app.NewFilesystem()
	if err != nil {
		return 0, err
	}
	defer fsys.Close()
	// A stalled bucket must not hold every upload for ever.
	ctx, cancel := context.WithTimeout(context.Background(), storeListTimeout)
	defer cancel()
	fsys.SetContext(ctx)
	files, err := fsys.List("")
	if err != nil {
		return 0, err
	}
	var total int64
	for _, f := range files {
		total += f.Size
	}
	return total, nil
}

// storedBytes is the total size of the stored files: from the cache while it is younger than
// storeTTL, else from a listing (shared with concurrent callers).
func storedBytes(app core.App) (int64, error) {
	storeMu.Lock()
	if !storeAt.IsZero() {
		if age := time.Since(storeAt); age < storeTTL {
			bytes := storeBytes
			if age >= storeRefreshAt {
				startStoreFlightLocked(app)
			}
			storeMu.Unlock()
			return bytes, nil
		}
	}
	f := startStoreFlightLocked(app)
	storeMu.Unlock()
	<-f.done
	return f.total, f.err
}

// startStoreFlightLocked returns the running listing, or starts one. storeMu must be held.
func startStoreFlightLocked(app core.App) *storeFlight {
	if storeCur != nil {
		return storeCur
	}
	f := &storeFlight{done: make(chan struct{})}
	storeCur = f
	list := listStoreSize
	go func() {
		total, err := list(app)
		storeMu.Lock()
		f.total, f.err = total, err
		if err == nil {
			storeBytes, storeAt = total, time.Now()
		}
		if storeCur == f {
			storeCur = nil
		}
		storeMu.Unlock()
		close(f.done)
	}()
	return f
}

// checkStoreRoom refuses a new inspiration while the store is over its limit. When the size cannot
// be read it lets the upload through: a broken listing must not block the app.
func checkStoreRoom(e *core.RecordEvent) error {
	n, err := storedBytes(e.App)
	if err != nil {
		e.App.Logger().Warn("storage size unknown", "error", err)
		return e.Next()
	}
	storeMu.Lock()
	limit := maxStoreBytes
	storeMu.Unlock()
	if n > limit {
		return apis.NewApiError(http.StatusRequestEntityTooLarge, "Ο αποθηκευτικός χώρος είναι γεμάτος. / The storage is full.", nil)
	}
	return e.Next()
}
