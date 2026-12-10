package mb

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pocketbase/pocketbase/core"
)

// A file replaced while its embed runs must be embedded again even when the queue is full.
func TestEmbedRequeueSurvivesFullQueue(t *testing.T) {
	m := &Embedder{
		queue:   make(chan string), // no room: a send would block
		stop:    make(chan struct{}),
		inQueue: map[string]struct{}{"a": {}},
		requeue: map[string]struct{}{},
	}
	runs := 0
	m.drain("a", func(id string) {
		runs++
		if runs == 1 {
			m.enqueue(id, true) // a new file arrives during the run
		}
	})
	if runs != 2 {
		t.Fatalf("runs %d, want 2", runs)
	}
	if len(m.inQueue) != 0 || len(m.requeue) != 0 {
		t.Fatalf("left marked: %v %v", m.inQueue, m.requeue)
	}
}

func fakeStoreList(t *testing.T, total int64) (calls *atomic.Int32, release chan struct{}) {
	t.Helper()
	calls, release = &atomic.Int32{}, make(chan struct{})
	old := listStoreSize
	listStoreSize = func(core.App) (int64, error) {
		calls.Add(1)
		<-release
		return total, nil
	}
	t.Cleanup(func() {
		storeMu.Lock()
		listStoreSize, storeAt, storeBytes, storeCur = old, time.Time{}, 0, nil
		storeMu.Unlock()
	})
	return calls, release
}

func setStore(bytes int64, age time.Duration) {
	storeMu.Lock()
	storeBytes, storeAt = bytes, time.Now().Add(-age)
	storeMu.Unlock()
}

func TestStoreColdCallersShareOneListing(t *testing.T) {
	calls, release := fakeStoreList(t, 42)
	setStore(0, 0)
	storeMu.Lock()
	storeAt = time.Time{}
	storeMu.Unlock()
	var wg sync.WaitGroup
	got := make([]int64, 8)
	for i := range got {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got[i], _ = storedBytes(nil)
		}()
	}
	time.Sleep(30 * time.Millisecond)
	close(release)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("listings %d, want 1", calls.Load())
	}
	for _, g := range got {
		if g != 42 {
			t.Fatalf("got %v", got)
		}
	}
}

func TestStoreExpiredWaitsForListing(t *testing.T) {
	_, release := fakeStoreList(t, 7)
	setStore(1, storeTTL+time.Minute)
	close(release)
	if n, err := storedBytes(nil); err != nil || n != 7 {
		t.Fatalf("expired size: %d %v, want 7", n, err)
	}
}

func TestStoreRefreshesBeforeExpiry(t *testing.T) {
	calls, release := fakeStoreList(t, 9)
	setStore(1, storeRefreshAt+time.Second)
	if n, _ := storedBytes(nil); n != 1 {
		t.Fatalf("near expiry must answer from cache: %d", n)
	}
	if n, _ := storedBytes(nil); n != 1 || calls.Load() > 1 {
		t.Fatalf("second call: %d, listings %d", n, calls.Load())
	}
	close(release)
	storeMu.Lock()
	f := storeCur
	storeMu.Unlock()
	if f != nil {
		<-f.done
	}
	if n, _ := storedBytes(nil); n != 9 || calls.Load() != 1 {
		t.Fatalf("after refresh: %d, listings %d", n, calls.Load())
	}
}
