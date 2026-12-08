package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

// described_images: how many images the project had when its description was last saved (or when the
// owner dismissed the offer to refresh it). The web app offers a new draft once the project has grown
// well past that. Existing descriptions count as written for the images they have now, so nobody gets
// a sudden offer on every project.
func init() {
	m.Register(func(app core.App) error {
		c, err := app.FindCollectionByNameOrId("projects")
		if err != nil {
			return err
		}
		c.Fields.Add(&core.NumberField{Name: "described_images", OnlyInt: true, Min: ptrFloat(0)})
		if err := app.Save(c); err != nil {
			return err
		}
		_, err = app.DB().NewQuery(`UPDATE projects SET described_images =
			(SELECT COUNT(*) FROM inspirations i WHERE i.project_id = projects.id)
			WHERE TRIM(description) != ''`).Execute()
		return err
	}, nil)
}

func ptrFloat(v float64) *float64 { return &v }
