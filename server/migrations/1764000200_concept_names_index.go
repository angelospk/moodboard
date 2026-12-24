package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

// Composite index for concept_names lookups filtering by both user_id and project.
func init() {
	m.Register(func(app core.App) error {
		c, err := app.FindCollectionByNameOrId("concept_names")
		if err != nil {
			return err
		}
		c.AddIndex("idx_concept_names_user_project", false, "user_id, project", "")
		return app.Save(c)
	}, func(app core.App) error {
		c, err := app.FindCollectionByNameOrId("concept_names")
		if err != nil {
			return nil
		}
		c.RemoveIndex("idx_concept_names_user_project")
		return app.Save(c)
	})
}
