package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

// Composite indexes for hot filtered queries:
//   - inspirations(user_id, project_id, created_at): public boards, project summaries, MCP search
//   - image_features(user_id, model, dim): embed status count and model-scoped scans
func init() {
	m.Register(func(app core.App) error {
		if ins, err := app.FindCollectionByNameOrId("inspirations"); err == nil {
			ins.AddIndex("idx_inspirations_user_project", false, "user_id, project_id, created_at", "")
			if err := app.Save(ins); err != nil {
				return err
			}
		}
		if feat, err := app.FindCollectionByNameOrId("image_features"); err == nil {
			feat.AddIndex("idx_image_features_user_model_dim", false, "user_id, model, dim", "")
			if err := app.Save(feat); err != nil {
				return err
			}
		}
		return nil
	}, func(app core.App) error {
		if ins, err := app.FindCollectionByNameOrId("inspirations"); err == nil {
			ins.RemoveIndex("idx_inspirations_user_project")
			_ = app.Save(ins)
		}
		if feat, err := app.FindCollectionByNameOrId("image_features"); err == nil {
			feat.RemoveIndex("idx_image_features_user_model_dim")
			_ = app.Save(feat)
		}
		return nil
	})
}
