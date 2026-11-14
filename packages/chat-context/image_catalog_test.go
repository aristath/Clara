package chatcontext

import (
	"strings"
	"testing"
)

func TestImageValuesPreserveDescriptionsAndModelAvailability(t *testing.T) {
	shared := New("id", "paint", "kind", "style", "description", "Soft watercolor with natural faces", "keywords", []any{"hidden"})
	private := New("id", "scene", "kind", "scene", "name", "Evening scene")
	catalog := New("defaultModel", "a", "models", []any{
		New("id", "a", "name", "A", "defaultPresets", []any{New("id", "paint", "strength", 0.7)}, "presets", []any{shared, private}),
		New("id", "b", "name", "B", "presets", []any{shared}), New("id", "broken", "available", false),
	})
	{
		values := ImageCatalogValues(catalog)
		expected := "paint | Soft watercolor with natural faces"

		if values.Get("IMAGE_STYLE_PRESETS") != expected || values.Get("IMAGE_SCENE_PRESETS") != "scene | Evening scene | a" || values.Get("IMAGE_MODELS") != "a | A\nb | B" || values.Get("IMAGE_DEFAULT_PRESETS") != `[{"id":"paint","strength":0.7}]` || strings.Contains(js(values), "hidden") || strings.Contains(js(values), "raw") {
			t.Fatal(js(values))
		}
	}
}

func TestImageValuesKeepEverySharedPresetOnce(t *testing.T) {
	choices := []any{}
	for i := range 100 {
		choices = append(choices, New("id", js(i), "description", "A long descriptive preset entry"))
	}
	catalog := New("models", []any{New("id", "a", "presets", choices), New("id", "b", "presets", choices)})
	{
		rows := text(ImageCatalogValues(catalog).Get("IMAGE_CONTENT_PRESETS"))
		if len(strings.Split(rows, "\n")) != 100 {
			t.Fatal(rows)
		}
		for i := range 100 {
			if strings.Count("\n"+rows, "\n"+js(i)+" | ") != 1 {
				t.Fatal(rows)
			}
		}
	}
}
