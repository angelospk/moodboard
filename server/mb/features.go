package mb

import (
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"io"
	"math"
	"math/bits"
	"sort"
	"strconv"
	"sync"
	"time"

	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/filesystem"
	_ "golang.org/x/image/webp"
)

// Local features of an image: dominant colors and a perceptual hash. No network, no AI. They are
// computed from the 480x0 thumbnail, so a decode costs little memory.

const maxColors = 5

// AnalyzeImage decodes an image and returns up to five dominant colors ("#rrggbb", most common
// first) and its 64-bit difference hash.
func AnalyzeImage(r io.Reader) ([]string, uint64, error) {
	colors, hash, _, err := analyze(r)
	return colors, hash, err
}

// analyze is AnalyzeImage plus whether the picture is flat (one tone, no shapes to compare).
func analyze(r io.Reader) (colors []string, hash uint64, flat bool, err error) {
	img, _, err := image.Decode(r)
	if err != nil {
		return nil, 0, false, err
	}
	hash, flat = dHash(img)
	return dominantColors(img), hash, flat, nil
}

type bucket struct {
	n       int
	r, g, b int // sums
}

func (b *bucket) mean() (int, int, int) { return b.r / b.n, b.g / b.n, b.b / b.n }

func dist2(r1, g1, b1, r2, g2, b2 int) int {
	return (r1-r2)*(r1-r2) + (g1-g2)*(g1-g2) + (b1-b2)*(b1-b2)
}

// rgbaToNRGBA un-premultiplies an image.RGBA pixel to non-alpha-premultiplied 8-bit channels,
// matching color.NRGBAModel.Convert(color.RGBA{...}).
func rgbaToNRGBA(r, g, b, a uint8) (uint8, uint8, uint8, uint8) {
	if a == 255 {
		return r, g, b, 255
	}
	if a == 0 {
		return 0, 0, 0, 0
	}
	a32 := uint32(a) * 0x101
	return uint8(((uint32(r) * 0x101 * 0xffff) / a32) >> 8),
		uint8(((uint32(g) * 0x101 * 0xffff) / a32) >> 8),
		uint8(((uint32(b) * 0x101 * 0xffff) / a32) >> 8),
		a
}

// pixelNRGBA reads (r, g, b, a) without allocating an interface value for common concrete image types.
func pixelNRGBA(img image.Image, x, y int) (uint8, uint8, uint8, uint8) {
	switch im := img.(type) {
	case *image.NRGBA:
		o := im.PixOffset(x, y)
		return im.Pix[o], im.Pix[o+1], im.Pix[o+2], im.Pix[o+3]
	case *image.RGBA:
		o := im.PixOffset(x, y)
		return rgbaToNRGBA(im.Pix[o], im.Pix[o+1], im.Pix[o+2], im.Pix[o+3])
	case *image.YCbCr:
		yi := im.YOffset(x, y)
		ci := im.COffset(x, y)
		r, g, b := color.YCbCrToRGB(im.Y[yi], im.Cb[ci], im.Cr[ci])
		return r, g, b, 255
	case *image.Gray:
		v := im.Pix[im.PixOffset(x, y)]
		return v, v, v, 255
	case *image.Paletted:
		c := color.NRGBAModel.Convert(im.Palette[im.ColorIndexAt(x, y)]).(color.NRGBA)
		return c.R, c.G, c.B, c.A
	default:
		c := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
		return c.R, c.G, c.B, c.A
	}
}

// dominantColors groups the pixels in 4096 buckets (4 bits per channel), then merges buckets that
// are close, so a soft gradient gives one color and not twenty. Transparent pixels are ignored.
func dominantColors(img image.Image) []string {
	bd := img.Bounds()
	step := 1
	if m := max(bd.Dx(), bd.Dy()); m > 128 {
		step = m / 128
	}
	var buckets [4096]bucket
	total := 0
	switch im := img.(type) {
	case *image.NRGBA:
		pix, stride := im.Pix, im.Stride
		for y := bd.Min.Y; y < bd.Max.Y; y += step {
			row := (y - im.Rect.Min.Y) * stride
			for x := bd.Min.X; x < bd.Max.X; x += step {
				o := row + (x-im.Rect.Min.X)*4
				a := pix[o+3]
				if a < 128 {
					continue
				}
				r, g, b := pix[o], pix[o+1], pix[o+2]
				k := int(r>>4)<<8 | int(g>>4)<<4 | int(b>>4)
				bk := &buckets[k]
				bk.n++
				bk.r += int(r)
				bk.g += int(g)
				bk.b += int(b)
				total++
			}
		}
	case *image.RGBA:
		pix, stride := im.Pix, im.Stride
		for y := bd.Min.Y; y < bd.Max.Y; y += step {
			row := (y - im.Rect.Min.Y) * stride
			for x := bd.Min.X; x < bd.Max.X; x += step {
				o := row + (x-im.Rect.Min.X)*4
				a := pix[o+3]
				if a < 128 {
					continue
				}
				r, g, b, _ := rgbaToNRGBA(pix[o], pix[o+1], pix[o+2], a)
				k := int(r>>4)<<8 | int(g>>4)<<4 | int(b>>4)
				bk := &buckets[k]
				bk.n++
				bk.r += int(r)
				bk.g += int(g)
				bk.b += int(b)
				total++
			}
		}
	case *image.YCbCr:
		for y := bd.Min.Y; y < bd.Max.Y; y += step {
			for x := bd.Min.X; x < bd.Max.X; x += step {
				yi := im.YOffset(x, y)
				ci := im.COffset(x, y)
				r, g, b := color.YCbCrToRGB(im.Y[yi], im.Cb[ci], im.Cr[ci])
				k := int(r>>4)<<8 | int(g>>4)<<4 | int(b>>4)
				bk := &buckets[k]
				bk.n++
				bk.r += int(r)
				bk.g += int(g)
				bk.b += int(b)
				total++
			}
		}
	default:
		for y := bd.Min.Y; y < bd.Max.Y; y += step {
			for x := bd.Min.X; x < bd.Max.X; x += step {
				r, g, b, a := pixelNRGBA(img, x, y)
				if a < 128 {
					continue
				}
				k := int(r>>4)<<8 | int(g>>4)<<4 | int(b>>4)
				bk := &buckets[k]
				bk.n++
				bk.r += int(r)
				bk.g += int(g)
				bk.b += int(b)
				total++
			}
		}
	}
	if total == 0 {
		return []string{}
	}
	all := make([]*bucket, 0, 64)
	for i := range buckets {
		if buckets[i].n > 0 {
			all = append(all, &buckets[i])
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].n != all[j].n {
			return all[i].n > all[j].n
		}
		return all[i].r+all[i].g+all[i].b > all[j].r+all[j].g+all[j].b // stable order for equal counts
	})
	const merge = 40 * 40 // colors closer than 40 (of 441) in RGB are one color
	chosen := make([]bucket, 0, maxColors)
	for _, b := range all {
		br, bg, bb := b.mean()
		near := -1
		for idx := range chosen {
			cr, cg, cb := chosen[idx].mean()
			if dist2(br, bg, bb, cr, cg, cb) < merge {
				near = idx
				break
			}
		}
		switch {
		case near >= 0:
			chosen[near].n += b.n
			chosen[near].r += b.r
			chosen[near].g += b.g
			chosen[near].b += b.b
		case len(chosen) < maxColors:
			chosen = append(chosen, *b)
		}
	}
	sort.SliceStable(chosen, func(i, j int) bool { return chosen[i].n > chosen[j].n })
	out := make([]string, 0, len(chosen))
	for i := range chosen {
		if chosen[i].n*50 < total { // under 2% of the picture
			continue
		}
		r, g, b := chosen[i].mean()
		out = append(out, fmt.Sprintf("#%02x%02x%02x", r, g, b))
	}
	return out
}

// flatRange is the brightness spread (of 255) under which a picture has no shapes to hash.
const flatRange = 6

func lumPixel(r, g, b, a uint8) float64 {
	lum := 0.299*float64(r) + 0.587*float64(g) + 0.114*float64(b)
	if a == 255 {
		return lum
	}
	af := float64(a) / 255
	return lum*af + 255*(1-af)
}

// dHash is the difference hash: the picture as 9x8 gray cells (box average, transparent = white),
// one bit for each "left cell is brighter than the right one". Size and small edits change few bits.
// flat is true when the cells differ by less than flatRange: every flat picture would hash alike.
func dHash(img image.Image) (hash uint64, flat bool) {
	bd := img.Bounds()
	w, h := bd.Dx(), bd.Dy()
	var cell [8][9]float64
	// Precompute cell boundaries once.
	var ys [9]int
	for cy := 0; cy <= 8; cy++ {
		ys[cy] = bd.Min.Y + cy*h/8
	}
	var xs [10]int
	for cx := 0; cx <= 9; cx++ {
		xs[cx] = bd.Min.X + cx*w/9
	}

	switch im := img.(type) {
	case *image.NRGBA:
		pix, stride := im.Pix, im.Stride
		for cy := 0; cy < 8; cy++ {
			y0, y1 := ys[cy], ys[cy+1]
			if y1 <= y0 {
				y1 = y0 + 1
			}
			if y1 > bd.Max.Y {
				y1 = bd.Max.Y
			}
			for cx := 0; cx < 9; cx++ {
				x0, x1 := xs[cx], xs[cx+1]
				if x1 <= x0 {
					x1 = x0 + 1
				}
				if x1 > bd.Max.X {
					x1 = bd.Max.X
				}
				var sum float64
				n := 0
				for y := y0; y < y1; y++ {
					row := (y - im.Rect.Min.Y) * stride
					for x := x0; x < x1; x++ {
						o := row + (x-im.Rect.Min.X)*4
						sum += lumPixel(pix[o], pix[o+1], pix[o+2], pix[o+3])
						n++
					}
				}
				if n > 0 {
					cell[cy][cx] = sum / float64(n)
				}
			}
		}
	case *image.RGBA:
		pix, stride := im.Pix, im.Stride
		for cy := 0; cy < 8; cy++ {
			y0, y1 := ys[cy], ys[cy+1]
			if y1 <= y0 {
				y1 = y0 + 1
			}
			if y1 > bd.Max.Y {
				y1 = bd.Max.Y
			}
			for cx := 0; cx < 9; cx++ {
				x0, x1 := xs[cx], xs[cx+1]
				if x1 <= x0 {
					x1 = x0 + 1
				}
				if x1 > bd.Max.X {
					x1 = bd.Max.X
				}
				var sum float64
				n := 0
				for y := y0; y < y1; y++ {
					row := (y - im.Rect.Min.Y) * stride
					for x := x0; x < x1; x++ {
						o := row + (x-im.Rect.Min.X)*4
						r, g, b, a := rgbaToNRGBA(pix[o], pix[o+1], pix[o+2], pix[o+3])
						sum += lumPixel(r, g, b, a)
						n++
					}
				}
				if n > 0 {
					cell[cy][cx] = sum / float64(n)
				}
			}
		}
	case *image.YCbCr:
		// For YCbCr (JPEG), BT.601 Y IS the exact 0.299R + 0.587G + 0.114B luma!
		for cy := 0; cy < 8; cy++ {
			y0, y1 := ys[cy], ys[cy+1]
			if y1 <= y0 {
				y1 = y0 + 1
			}
			if y1 > bd.Max.Y {
				y1 = bd.Max.Y
			}
			for cx := 0; cx < 9; cx++ {
				x0, x1 := xs[cx], xs[cx+1]
				if x1 <= x0 {
					x1 = x0 + 1
				}
				if x1 > bd.Max.X {
					x1 = bd.Max.X
				}
				var sum int
				n := 0
				for y := y0; y < y1; y++ {
					row := (y - im.Rect.Min.Y) * im.YStride
					for x := x0; x < x1; x++ {
						sum += int(im.Y[row+(x-im.Rect.Min.X)])
						n++
					}
				}
				if n > 0 {
					cell[cy][cx] = float64(sum) / float64(n)
				}
			}
		}
	default:
		for cy := 0; cy < 8; cy++ {
			y0, y1 := ys[cy], ys[cy+1]
			if y1 <= y0 {
				y1 = y0 + 1
			}
			if y1 > bd.Max.Y {
				y1 = bd.Max.Y
			}
			for cx := 0; cx < 9; cx++ {
				x0, x1 := xs[cx], xs[cx+1]
				if x1 <= x0 {
					x1 = x0 + 1
				}
				if x1 > bd.Max.X {
					x1 = bd.Max.X
				}
				var sum float64
				n := 0
				for y := y0; y < y1; y++ {
					for x := x0; x < x1; x++ {
						r, g, b, a := pixelNRGBA(img, x, y)
						sum += lumPixel(r, g, b, a)
						n++
					}
				}
				if n > 0 {
					cell[cy][cx] = sum / float64(n)
				}
			}
		}
	}

	lo, hi := cell[0][0], cell[0][0]
	for cy := 0; cy < 8; cy++ {
		for cx := 0; cx < 9; cx++ {
			lo, hi = math.Min(lo, cell[cy][cx]), math.Max(hi, cell[cy][cx])
		}
	}
	for cy := 0; cy < 8; cy++ {
		for cx := 0; cx < 8; cx++ {
			hash <<= 1
			if cell[cy][cx] > cell[cy][cx+1] {
				hash |= 1
			}
		}
	}
	return hash, hi-lo < flatRange
}

func hamming(a, b uint64) int { return bits.OnesCount64(a ^ b) }

func hashHex(h uint64) string { return fmt.Sprintf("%016x", h) }

// flatHash is stored in image_features.phash for a flat picture: it is "done" but never a duplicate.
const flatHash = "flat"

func parseHash(s string) (uint64, bool) {
	h, err := strconv.ParseUint(s, 16, 64)
	return h, err == nil && len(s) == 16
}

// featuresRow returns the image_features row of an inspiration, or a new unsaved one.
func featuresRow(app core.App, r *core.Record) (*core.Record, error) {
	if f, err := app.FindFirstRecordByData("image_features", "inspiration_id", r.Id); err == nil {
		return f, nil
	}
	c, err := app.FindCachedCollectionByNameOrId("image_features")
	if err != nil {
		return nil, err
	}
	f := core.NewRecord(c)
	f.Set("inspiration_id", r.Id)
	f.Set("user_id", r.GetString("user_id"))
	return f, nil
}

// featuresFresh reports whether the colors and the hash already describe the record's image.
func featuresFresh(app core.App, r *core.Record) bool {
	f, err := app.FindFirstRecordByData("image_features", "inspiration_id", r.Id)
	if err != nil || f.GetString("image") != r.GetString("image") || f.GetString("phash") == "" {
		return false
	}
	// "[]" counts: a fully transparent image has no colors, and must not be recomputed on every save
	// (saving the record fires the update hook again).
	c := r.GetString("colors")
	return c != "" && c != "null"
}

// featMu serializes writes to image_features rows: the local features and the embedder both update
// the same row, and each must keep the other's fields.
var featMu sync.Mutex

func saveFeatures(app core.App, r *core.Record, name, phash string) error {
	featMu.Lock()
	defer featMu.Unlock()
	f, err := featuresRow(app, r)
	if err != nil {
		return err
	}
	if f.GetString("image") != name { // a replaced file: the old vector no longer fits
		f.Set("vec", "")
		f.Set("model", "")
		f.Set("dim", 0)
	}
	f.Set("image", name)
	f.Set("phash", phash)
	f.IgnoreUnchangedFields(true)
	return app.Save(f)
}

// ensureFeaturesFS computes colors and hash using an already-opened filesystem.
func ensureFeaturesFS(app core.App, fsys *filesystem.System, r *core.Record, done <-chan struct{}) (bool, error) {
	name := r.GetString("image")
	if name == "" || featuresFresh(app, r) {
		return false, nil
	}
	if _, err := ensureThumbFS(fsys, r, done); err != nil {
		return false, err
	}
	rd, err := fsys.GetReader(thumbKeyOf(r))
	if err != nil {
		return false, err // no thumbnail yet (stopped while waiting for the slot) or unsupported format
	}
	defer rd.Close()
	colors, hash, flat, err := analyze(rd)
	if err != nil {
		return false, err
	}
	phash := hashHex(hash)
	if flat {
		phash = flatHash
	}
	// Re-read: the user may have edited the record while we decoded. A replaced file makes this result
	// old (its own job follows); write only the colors.
	if r, err = app.FindRecordById("inspirations", r.Id); err != nil {
		return false, err
	}
	if r.GetString("image") != name {
		return false, nil
	}
	if err := saveFeatures(app, r, name, phash); err != nil {
		return false, err
	}
	// Plain SQL update writes colors without bumping updated_at or firing spurious SSE update events.
	cb, err := json.Marshal(colors)
	if err != nil {
		return false, err
	}
	_, err = app.DB().Update("inspirations", dbx.Params{"colors": string(cb)}, dbx.HashExp{"id": r.Id}).Execute()
	return err == nil, err
}

// ensureFeatures computes the colors and the hash of the record's image when they are missing or
// stale. It reads the thumbnail (making it first, inside the shared slot). It reports whether it
// computed them. An image with no readable thumbnail gives an error and no row.
func ensureFeatures(app core.App, r *core.Record, done <-chan struct{}) (bool, error) {
	name := r.GetString("image")
	if name == "" || featuresFresh(app, r) {
		return false, nil
	}
	fsys, err := app.NewFilesystem()
	if err != nil {
		return false, err
	}
	defer fsys.Close()
	return ensureFeaturesFS(app, fsys, r, done)
}

// BackfillFeatures computes the missing colors and hashes of all inspirations, one at a time, with
// a pause after each one it makes, until stop is closed (nil = never). It returns how many it made.
func BackfillFeatures(app core.App, pause time.Duration, stop <-chan struct{}) int {
	// One SQL LEFT JOIN finds only rows lacking colors or a fresh phash (no N+1 per image).
	var ids []struct {
		Id string `db:"id"`
	}
	err := app.DB().NewQuery(`SELECT i.id AS id FROM inspirations i
		LEFT JOIN image_features f ON f.inspiration_id = i.id
		WHERE i.image != ''
		  AND (f.id IS NULL OR f.phash = '' OR f.image != i.image
		       OR i.colors IS NULL OR i.colors = '' OR i.colors = 'null')`).All(&ids)
	if err != nil {
		app.Logger().Warn("features backfill: list failed", "error", err)
		return 0
	}
	if len(ids) == 0 {
		return 0
	}
	fsys, err := app.NewFilesystem()
	if err != nil {
		app.Logger().Warn("features backfill: filesystem failed", "error", err)
		return 0
	}
	defer fsys.Close()
	made := 0
	for _, row := range ids {
		select {
		case <-stop:
			return made
		default:
		}
		r, err := app.FindRecordById("inspirations", row.Id)
		if err != nil {
			continue
		}
		ok, err := ensureFeaturesFS(app, fsys, r, stop)
		if err != nil {
			app.Logger().Warn("features backfill failed", "record", r.Id, "error", err)
		}
		if !ok {
			continue
		}
		made++
		select {
		case <-stop:
			return made
		case <-time.After(pause):
		}
	}
	if made > 0 {
		app.Logger().Info("features backfill done", "made", made)
	}
	return made
}
