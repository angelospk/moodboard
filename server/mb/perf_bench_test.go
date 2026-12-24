package mb

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"math/rand"
	"strconv"
	"testing"
)

func makeBenchIndex(n, dim int) (*userIndex, []float32) {
	rng := rand.New(rand.NewSource(42))
	ix := &userIndex{
		dim:     dim,
		entries: make([]vecEntry, n),
		byID:    make(map[string]int, n),
		embIdx:  make([]int, n),
		vecs:    make([]float32, n*dim),
	}
	projects := []string{"p1", "p2", "p3", "p4", ""}
	for i := 0; i < n; i++ {
		id := "img" + strconv.Itoa(i)
		off := i * dim
		v := ix.vecs[off : off+dim]
		var norm float64
		for j := 0; j < dim; j++ {
			x := rng.Float32()*2 - 1
			v[j] = x
			norm += float64(x) * float64(x)
		}
		inv := float32(1 / math.Sqrt(norm))
		for j := 0; j < dim; j++ {
			v[j] *= inv
		}
		ix.entries[i] = vecEntry{
			id:      id,
			project: projects[i%len(projects)],
			vecPos:  i,
			hash:    rng.Uint64(),
			hasHash: true,
		}
		ix.embIdx[i] = i
		ix.byID[id] = i
	}
	// Plant a few near-duplicate pairs.
	for i := 0; i < 20 && i*2+1 < n; i++ {
		ix.entries[i*2+1].hash = ix.entries[i*2].hash ^ uint64(1<<(i%60)) ^ uint64(1<<((i+7)%60))
	}
	q := make([]float32, dim)
	var norm float64
	for j := 0; j < dim; j++ {
		x := rng.Float32()*2 - 1
		q[j] = x
		norm += float64(x) * float64(x)
	}
	inv := float32(1 / math.Sqrt(norm))
	for j := 0; j < dim; j++ {
		q[j] *= inv
	}
	return ix, q
}

func BenchmarkTop2000x768(b *testing.B) {
	ix, q := makeBenchIndex(2000, 768)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = ix.top(q, nil, "", 24)
	}
}

func BenchmarkTop10000x768(b *testing.B) {
	ix, q := makeBenchIndex(10000, 768)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = ix.top(q, nil, "", 24)
	}
}

func BenchmarkSimilar2000x768(b *testing.B) {
	ix, _ := makeBenchIndex(2000, 768)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, hits, _ := ix.similar(ix.entries[0].id, ix.entries[0].project, false, 12)
		_ = hits
	}
}

func BenchmarkDuplicatesAll2000(b *testing.B) {
	ix, _ := makeBenchIndex(2000, 8)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = ix.findDuplicates("", "")
	}
}

func BenchmarkDuplicatesSingle2000(b *testing.B) {
	ix, _ := makeBenchIndex(2000, 8)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = ix.findDuplicates("", ix.entries[0].id)
	}
}

func TestFindDuplicatesExactParityWithBruteForce(t *testing.T) {
	ix, _ := makeBenchIndex(250, 8)
	// Add extra boundary pairs at Hamming distance 0, 5, 6, 7.
	ix.entries[100].hash = ix.entries[99].hash
	ix.entries[102].hash = ix.entries[101].hash ^ 0x1f                                                                  // dist 5
	ix.entries[104].hash = ix.entries[103].hash ^ 0x3f                                                                  // dist 6
	ix.entries[106].hash = ix.entries[105].hash ^ 0x7f                                                                  // dist 7 (must NOT match)
	ix.entries[108].hash = ix.entries[107].hash ^ ((1 << 0) | (1 << 9) | (1 << 18) | (1 << 27) | (1 << 36) | (1 << 45)) // 1 bit in each of 6 bands -> dist 6 (must match via band 6!)

	got := ix.findDuplicates("", "")
	var want []dupPair
	for i := 0; i < len(ix.entries); i++ {
		if !ix.entries[i].hasHash {
			continue
		}
		for j := i + 1; j < len(ix.entries); j++ {
			if !ix.entries[j].hasHash {
				continue
			}
			if d := hamming(ix.entries[i].hash, ix.entries[j].hash); d <= dupMaxDistance {
				want = append(want, dupPair{ix.entries[i].id, ix.entries[j].id, d})
			}
		}
	}
	want = sortAndCapDups(want)
	if len(got) != len(want) {
		t.Fatalf("got %d pairs, want %d", len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("pair %d: got %+v, want %+v", i, got[i], want[i])
		}
	}
}

func BenchmarkAnalyzeImage480x360(b *testing.B) {
	img := image.NewNRGBA(image.Rect(0, 0, 480, 360))
	for y := 0; y < 360; y++ {
		for x := 0; x < 480; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x % 256), G: uint8(y % 256), B: uint8((x + y) % 256), A: 255})
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	raw := buf.Bytes()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_, _, _ = AnalyzeImage(bytes.NewReader(raw))
	}
}

func BenchmarkConcepts500x768(b *testing.B) {
	ix, _ := makeBenchIndex(500, 768)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		z := centredSlab(ix.vecs, 500, 768)
		_ = kmeansSlab(z, 500, 768, conceptDefaultK)
	}
}
