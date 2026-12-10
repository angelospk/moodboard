package mb_test

import (
	"errors"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"

	"moodboard/server/mb"
)

func setVec(t *testing.T, e *env, id string, v []float32, model string) {
	t.Helper()
	f := e.featuresOf(id)
	if f == nil {
		t.Fatalf("no features row for %s", id)
	}
	f.Set("vec", mb.EncodeVec(v))
	f.Set("model", model)
	if err := e.app.Save(f); err != nil {
		t.Fatal(err)
	}
}

// One stored vector and no embedder used to slice past an empty slab.
func TestIndexOneVectorWithoutEmbedder(t *testing.T) {
	e := newEnv(t)
	u, tok := e.user("a@x.gr")
	r := e.uploaded(tok, map[string]string{"user_id": u.Id})
	mb.WaitThumbs()
	setVec(t, e, r.Id, []float32{1, 0, 0, 0}, "any")
	dim, n, _, err := mb.IndexShape(e.app, u.Id)
	if err != nil || dim != 4 || n != 1 {
		t.Fatalf("dim %d, vectors %d, err %v", dim, n, err)
	}
}

// The configured size wins over an older vector of another size, and rows with only a hash take no
// room in the vector slab.
func TestIndexKeepsConfiguredDimension(t *testing.T) {
	s := newSem(t, mb.EmbedConfig{})
	setVec(t, s.e, s.red, []float32{1, 0}, "embed-test") // the first row, wrong size
	dim, n, slab, err := mb.IndexShape(s.e.app, s.alice)
	if err != nil || dim != testDim || n != 3 {
		t.Fatalf("dim %d (want %d), vectors %d (want 3), err %v", dim, testDim, n, err)
	}
	for _, id := range []string{s.red, s.orange, s.blue, s.green} {
		f := s.e.featuresOf(id)
		f.Set("vec", "")
		if err := s.e.app.Save(f); err != nil {
			t.Fatal(err)
		}
	}
	if _, n, slab, err = mb.IndexShape(s.e.app, s.alice); err != nil || n != 0 || slab != 0 {
		t.Fatalf("hash-only rows: vectors %d, slab cap %d, err %v", n, slab, err)
	}
}

// racingApp runs during() right after it reads a record, and can fail the read.
type racingApp struct {
	core.App
	during func()
	err    error
}

func (a racingApp) FindRecordById(c any, id string, f ...func(q *dbx.SelectQuery) error) (*core.Record, error) {
	if a.err != nil {
		return nil, a.err
	}
	r, err := a.App.FindRecordById(c, id, f...)
	if a.during != nil {
		a.during()
	}
	return r, err
}

func TestIndexUpsertKeepsNewerProject(t *testing.T) {
	s := newSem(t, mb.EmbedConfig{})
	if err := mb.WarmIndex(s.e.app, s.alice); err != nil {
		t.Fatal(err)
	}
	mb.MoveInIndex(s.alice, s.red, s.p2) // a move the feature record has not seen
	mb.UpsertIndexFeature(s.e.app, s.e.app, s.e.featuresOf(s.red))
	if _, found, p := mb.CachedEntry(s.alice, s.red); !found || p != s.p2 {
		t.Fatalf("project went back: found %v, project %q, want %q", found, p, s.p2)
	}
}

func TestIndexUpsertAfterDeleteDoesNotRevive(t *testing.T) {
	s := newSem(t, mb.EmbedConfig{})
	if err := mb.WarmIndex(s.e.app, s.alice); err != nil {
		t.Fatal(err)
	}
	f := s.e.featuresOf(s.red)
	hook := racingApp{App: s.e.app, during: func() {
		red, _ := s.e.app.FindRecordById("inspirations", s.red)
		if err := s.e.app.Delete(red); err != nil {
			t.Error(err)
		}
	}}
	mb.UpsertIndexFeature(s.e.app, hook, f)
	if cached, found, _ := mb.CachedEntry(s.alice, s.red); cached && found {
		t.Fatal("a stale upsert brought a deleted image back")
	}
}

func TestIndexUpsertDBErrorRebuilds(t *testing.T) {
	s := newSem(t, mb.EmbedConfig{})
	if err := mb.WarmIndex(s.e.app, s.alice); err != nil {
		t.Fatal(err)
	}
	mb.UpsertIndexFeature(s.e.app, racingApp{App: s.e.app, err: errors.New("database is locked")}, s.e.featuresOf(s.red))
	if cached, _, _ := mb.CachedEntry(s.alice, s.red); cached {
		t.Fatal("a passing DB error must drop the index, not edit it")
	}
	if err := mb.WarmIndex(s.e.app, s.alice); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := mb.CachedEntry(s.alice, s.red); !found {
		t.Fatal("the rebuilt index lost a valid image")
	}
}

// A caller that waited on a build a change made stale must not get that build's (empty) result.
func TestIndexWaiterRetriesSupersededBuild(t *testing.T) {
	s := newSem(t, mb.EmbedConfig{})
	got, err := mb.WaitOnSupersededBuild(s.e.app, s.alice)
	if err != nil || !got {
		t.Fatalf("waiter got an index: %v, err %v", got, err)
	}
}
