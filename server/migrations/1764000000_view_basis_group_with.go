package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

// image_features.basis: what the vector was made from ("v1|" + the crop). A vector made before the
// owner's crop or without the frame trim has an empty basis, so the backfill makes it once more.
// inspirations.group_with: the id of another image of the owner; the concept groups keep the two
// together.
func init() {
	m.Register(func(app core.App) error {
		f, err := app.FindCollectionByNameOrId("image_features")
		if err != nil {
			return err
		}
		f.Fields.Add(&core.TextField{Name: "basis", Max: 100})
		if err := app.Save(f); err != nil {
			return err
		}
		ins, err := app.FindCollectionByNameOrId("inspirations")
		if err != nil {
			return err
		}
		ins.Fields.Add(&core.TextField{Name: "group_with", Max: 50})
		return app.Save(ins)
	}, func(app core.App) error {
		if f, err := app.FindCollectionByNameOrId("image_features"); err == nil {
			f.Fields.RemoveByName("basis")
			if err := app.Save(f); err != nil {
				return err
			}
		}
		ins, err := app.FindCollectionByNameOrId("inspirations")
		if err != nil {
			return err
		}
		ins.Fields.RemoveByName("group_with")
		return app.Save(ins)
	})
}
