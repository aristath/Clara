package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestEditableImageCatalogKeepsCurrentControlsAndIsolatesDamagedChoices(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	contextImageRecipe(t, h.root)
	directory := filepath.Join(h.root, "playbooks/generate-clara-image")
	put := func(name string, value any) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(directory, name), j.Encode(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	recipe := j.New("default_model", "sketch", "models", j.New("sketch", j.New("name", "Sketch", "pipeline", "drawing")), "pipelines", j.New("drawing", j.New("config", "drawing.json", "prepare", "prepare.sh", "render", "render.sh", "files", []any{})))
	put("recipe.json", recipe)
	properties := j.New("brush", j.New("type", "string"), "passes", j.New("type", "integer"), "enabled", j.New("type", "boolean"))
	put("drawing.json", j.New("operations", []any{"generate", "edit"}, "defaults", j.New("brush", "soft", "passes", "3", "enabled", "false"), "fields", []any{j.New("key", "brush", "label", "Brush", "catalog", "brushes.json"), j.New("key", "passes", "min", "1"), j.New("key", "enabled")}, "properties", j.New("generate", properties, "edit", properties)))
	put("brushes.json", []any{j.New("id", "soft", "name", "Soft brush")})
	tools := j.New()
	for _, name := range []string{"generate_image", "edit_image"} {
		tools.Set(name, j.New("type", "function", "function", j.New("name", name, "parameters", j.New("type", "object", "properties", j.New("model", j.New("type", "string"))))))
	}
	put("tools.json", tools)
	catalog, err := h.imageRecipe()
	model := objectValue(values(catalog.Get("models"))[0])
	fields := values(model.Get("fields"))
	if err != nil || !j.DeepEqual(model.Get("defaults"), j.New("brush", "soft", "passes", float64(3), "enabled", false)) || !j.DeepEqual(objectValue(fields[0]).Get("options"), []any{"soft"}) || !j.DeepEqual(objectValue(fields[0]).Get("optionLabels"), j.New("soft", "Soft brush")) || objectValue(fields[1]).Get("min") != float64(1) {
		t.Fatal("editable catalog lost controls or equivalent defaults", err, string(j.Encode(catalog)))
	}
	definition := func() *j.Object {
		t.Helper()
		reply := h.toolRegistry(j.New("op", "definition", "name", "edit_image"))
		if reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
		return toolProperties(objectValue(reply.Get("result")))
	}
	if !j.DeepEqual(objectValue(definition().Get("brush")).Get("enum"), []any{"soft"}) {
		t.Fatal("editable catalog missing from native tool schema")
	}
	put("brushes.json", []any{j.New("id", "new", "name", "New brush")})
	if !j.DeepEqual(objectValue(definition().Get("brush")).Get("enum"), []any{"new"}) {
		t.Fatal("native owner cached stale edited catalog")
	}
	objectValue(recipe.Get("models")).Set("broken", j.New("name", "Broken", "pipeline", "broken"))
	objectValue(recipe.Get("pipelines")).Set("broken", j.New("config", "bad.json"))
	put("recipe.json", recipe)
	if err := os.WriteFile(filepath.Join(directory, "bad.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	catalog, err = h.imageRecipe()
	if err != nil || len(values(catalog.Get("models"))) != 2 || objectValue(values(catalog.Get("models"))[1]).Get("available") != false || !strings.Contains(string(j.Encode(catalog.Get("warnings"))), "broken needs repair") || !j.DeepEqual(objectValue(definition().Get("model")).Get("enum"), []any{"sketch"}) {
		t.Fatal("damaged pipeline disabled healthy catalog", err, string(j.Encode(catalog)))
	}
	if err := os.WriteFile(filepath.Join(directory, "brushes.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	catalog, err = h.imageRecipe()
	if err != nil || objectValue(values(catalog.Get("models"))[0]).Get("available") != false || !strings.Contains(string(j.Encode(catalog.Get("warnings"))), "sketch needs repair") {
		t.Fatal("unreadable choices became authoritative empty options", err, string(j.Encode(catalog)))
	}
}
