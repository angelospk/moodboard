package mb

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"net/http"
	"sort"

	"github.com/pocketbase/pocketbase/core"
)

// The vector of an image comes from what the owner sees: the crop, and without the frame of a web
// page screenshot (white margins, a menu line). basis says which view a vector was made from.

const (
	viewBasis      = "v1"
	frameTol       = 24   // max channel difference that still counts as the border colour
	frameSideShare = 0.95 // share of a side's pixels that must have the border colour
	frameRowShare  = 0.5  // share of a row or column that must differ to count as content
	frameGap       = 2    // empty rows or columns allowed inside a run of content
	frameKeepMax   = 0.95 // a trim that keeps more of the area is not worth a new picture
	frameKeepMin   = 0.25 // a trim that keeps less is a misread
	viewJPEGq      = 90
)

// basisOf is the view of the record the vector must come from now.
func basisOf(r *core.Record) string {
	return basisOfCrop(r.GetString("crop"))
}

// basisOfCrop is basisOf for the raw crop field.
func basisOfCrop(raw string) string {
	b := viewBasis + "|"
	if c := cropOfRaw(raw); c != nil {
		b += fmt.Sprintf("%.4f,%.4f,%.4f,%.4f", c.X, c.Y, c.W, c.H)
	}
	return b
}

func rgb8(c color.Color) [3]int {
	r, g, b, _ := c.RGBA()
	return [3]int{int(r >> 8), int(g >> 8), int(b >> 8)}
}

func sameColor(a, b [3]int) bool {
	for i := range a {
		d := a[i] - b[i]
		if d > frameTol || d < -frameTol {
			return false
		}
	}
	return true
}

func median(v []int) int {
	sort.Ints(v)
	return v[len(v)/2]
}

// trimFrame returns the photo inside a web-page screenshot, else img.Bounds(). The outer ring of
// pixels must have one colour on all four sides; then the photo is the longest run of rows, and of
// columns, that differ from it.
func trimFrame(img image.Image) image.Rectangle {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 3 || h < 3 {
		return b
	}
	px := func(x, y int) [3]int { return rgb8(img.At(b.Min.X+x, b.Min.Y+y)) }
	var ch [3][]int
	add := func(c [3]int) {
		for i := range ch {
			ch[i] = append(ch[i], c[i])
		}
	}
	for x := 0; x < w; x++ {
		add(px(x, 0))
		add(px(x, h-1))
	}
	for y := 1; y < h-1; y++ {
		add(px(0, y))
		add(px(w-1, y))
	}
	bg := [3]int{median(ch[0]), median(ch[1]), median(ch[2])}

	side := func(n int, at func(i int) [3]int) bool {
		same := 0
		for i := 0; i < n; i++ {
			if sameColor(at(i), bg) {
				same++
			}
		}
		return float64(same) >= frameSideShare*float64(n)
	}
	if !side(w, func(i int) [3]int { return px(i, 0) }) || !side(w, func(i int) [3]int { return px(i, h-1) }) ||
		!side(h, func(i int) [3]int { return px(0, i) }) || !side(h, func(i int) [3]int { return px(w-1, i) }) {
		return b
	}

	// run returns the longest run of content lines in [0,n); a line is content when more than half
	// of its m pixels differ from bg.
	run := func(n, m int, at func(line, i int) [3]int) (int, int, bool) {
		bestS, bestLen, curS, last := -1, 0, -1, -1
		for l := 0; l < n; l++ {
			diff := 0
			for i := 0; i < m; i++ {
				if !sameColor(at(l, i), bg) {
					diff++
				}
			}
			if float64(diff) <= frameRowShare*float64(m) {
				continue
			}
			if curS >= 0 && l-last-1 > frameGap {
				if last-curS+1 > bestLen {
					bestS, bestLen = curS, last-curS+1
				}
				curS = -1
			}
			if curS < 0 {
				curS = l
			}
			last = l
		}
		if curS >= 0 && last-curS+1 > bestLen {
			bestS, bestLen = curS, last-curS+1
		}
		return bestS, bestS + bestLen, bestS >= 0
	}
	y0, y1, ok := run(h, w, func(l, i int) [3]int { return px(i, l) })
	if !ok {
		return b
	}
	x0, x1, ok := run(w, y1-y0, func(l, i int) [3]int { return px(l, y0+i) })
	if !ok {
		return b
	}
	r := image.Rect(b.Min.X+x0, b.Min.Y+y0, b.Min.X+x1, b.Min.Y+y1)
	keep := float64(r.Dx()*r.Dy()) / float64(w*h)
	if keep > frameKeepMax || keep < frameKeepMin {
		return b
	}
	return r
}

// viewOf applies the record's crop and the frame trim to the thumbnail. A picture that neither
// changes is returned as it is (the same bytes).
func viewOf(img aiImage, r *core.Record) (aiImage, error) {
	raw, err := base64.StdEncoding.DecodeString(img.b64)
	if err != nil {
		return aiImage{}, err
	}
	out, unchanged, err := cropAndTrimBytes(raw, r)
	if err != nil {
		return aiImage{}, err
	}
	if unchanged {
		return img, nil
	}
	return out, nil
}

// viewOfBytes applies the record's crop and the frame trim directly to raw image bytes, avoiding a
// base64 encode/decode round-trip.
func viewOfBytes(raw []byte, r *core.Record) (aiImage, error) {
	mt := http.DetectContentType(raw)
	if mt != "image/png" && mt != "image/jpeg" && mt != "image/webp" {
		return aiImage{}, fmt.Errorf("type %s not sent to the model", mt)
	}
	out, unchanged, err := cropAndTrimBytes(raw, r)
	if err != nil {
		return aiImage{}, err
	}
	if unchanged {
		return aiImage{mime: mt, b64: base64.StdEncoding.EncodeToString(raw)}, nil
	}
	return out, nil
}

func cropAndTrimBytes(raw []byte, r *core.Record) (aiImage, bool, error) {
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return aiImage{}, true, nil // the model may still read it
	}
	b := src.Bounds()
	rect := b
	if c := cropOf(r); c != nil {
		w, h := float64(b.Dx()), float64(b.Dy())
		x0 := b.Min.X + int(c.X*w+0.5)
		y0 := b.Min.Y + int(c.Y*h+0.5)
		x1 := b.Min.X + int((c.X+c.W)*w+0.5)
		y1 := b.Min.Y + int((c.Y+c.H)*h+0.5)
		if cr := image.Rect(x0, y0, x1, y1).Intersect(b); cr.Dx() >= 1 && cr.Dy() >= 1 {
			rect = cr
		}
	}
	sub := image.Image(src)
	if rect != b {
		sub = cropped{src, rect}
	}
	rect = trimFrame(sub)
	if rect == b {
		return aiImage{}, true, nil
	}
	// Flatten on white: JPEG has no alpha.
	out := image.NewRGBA(image.Rect(0, 0, rect.Dx(), rect.Dy()))
	draw.Draw(out, out.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.Draw(out, out.Bounds(), src, rect.Min, draw.Over)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, out, &jpeg.Options{Quality: viewJPEGq}); err != nil {
		return aiImage{}, false, err
	}
	return aiImage{mime: "image/jpeg", b64: base64.StdEncoding.EncodeToString(buf.Bytes())}, false, nil
}

// cropped is a view of part of an image, with the part's own bounds.
type cropped struct {
	image.Image
	r image.Rectangle
}

func (c cropped) Bounds() image.Rectangle { return c.r }
