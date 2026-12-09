package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

// concept_names: the names the model gave to groups of a user's images. It has no API rules, so only
// the server (and a superuser) can read it. A group takes the name of the stored row whose members
// overlap it most (Jaccard >= 0.6), so a group that grows a little keeps its name.
//
//	project  the project id of the scope ("" = all images)
//	members  the image ids of the group when it was named
func init() {
	m.Register(func(app core.App) error {
		users, err := app.FindCollectionByNameOrId("users")
		if err != nil {
			return err
		}
		c := core.NewBaseCollection("concept_names", "mbconceptnames")
		c.Fields.Add(
			owner(users.Id),
			&core.TextField{Name: "project", Max: 50},
			&core.JSONField{Name: "members", MaxSize: 100000},
			&core.TextField{Name: "name", Max: 200},
			&core.TextField{Name: "why", Max: 1000},
		)
		c.AddIndex("idx_concept_names_user", false, "user_id", "")
		return app.Save(c)
	}, func(app core.App) error {
		if c, err := app.FindCollectionByNameOrId("concept_names"); err == nil {
			return app.Delete(c)
		}
		return nil
	})
}
