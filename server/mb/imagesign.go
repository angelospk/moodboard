package mb

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
)

// Signed image URLs. The image bucket's host (images.haroldpoi.dev) is public; its Worker
// (worker/src/images.js) can require a signature that only this server issues, and only to the owner
// of the image. A URL then works until its exp (unix seconds) and not after. The secret is shared with
// the Worker (env MB_IMAGE_SIGN_SECRET here, IMAGE_SIGN_SECRET there); empty = off, and the route
// answers {} so the app keeps its plain URLs.

var imageSignSecret atomic.Value

// EnableImageSigning turns the signing route on with this secret ("" turns it off).
func EnableImageSigning(secret string) { imageSignSecret.Store(secret) }

// signStep: a signature is valid for 12-24 hours and changes only every 12 hours, so the browser can
// keep an image under the same URL for that long.
const signStep = 12 * 3600

// maxSignIds bounds one request.
const maxSignIds = 2000

// SignImagePath is base64url(HMAC-SHA256(secret, "<path>\n<exp>")), as the Worker checks it.
func SignImagePath(secret, path string, exp int64) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(path + "\n" + strconv.FormatInt(exp, 10)))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// handleSignedImages answers {"<id>/<file>": "exp=..&sig=.."} for the caller's own images among the
// asked ids. The key names the file, so the app never puts an old file's signature on a new file.
// The signed path is the storage key as it is (not URL-encoded): the Worker decodes the request path
// before it checks, so any encoding of the name passes.
func handleSignedImages(e *core.RequestEvent) error {
	var body struct {
		Ids []string `json:"ids"`
	}
	if err := e.BindBody(&body); err != nil || len(body.Ids) > maxSignIds {
		return e.BadRequestError(tr(e.Request, "Λάθος αίτημα.", "Bad request."), nil)
	}
	out := map[string]string{}
	secret, _ := imageSignSecret.Load().(string)
	if secret == "" || len(body.Ids) == 0 {
		return e.JSON(http.StatusOK, out)
	}
	ids := make([]any, len(body.Ids))
	for i, id := range body.Ids {
		ids[i] = id
	}
	var rows []struct {
		Id    string `db:"id"`
		Image string `db:"image"`
	}
	err := e.App.DB().Select("id", "image").From("inspirations").
		Where(dbx.HashExp{"user_id": e.Auth.Id}).
		AndWhere(dbx.In("id", ids...)).
		AndWhere(dbx.NewExp("image != ''")).
		All(&rows)
	if err != nil {
		return e.InternalServerError("", err)
	}
	exp := (time.Now().Unix()/signStep + 2) * signStep
	for _, r := range rows {
		path := "/mbinspirations/" + r.Id + "/" + r.Image
		out[r.Id+"/"+r.Image] = "exp=" + strconv.FormatInt(exp, 10) + "&sig=" + SignImagePath(secret, path, exp)
	}
	e.Response.Header().Set("Cache-Control", "no-store")
	return e.JSON(http.StatusOK, out)
}
