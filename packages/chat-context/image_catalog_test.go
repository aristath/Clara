package chatcontext

import (
	"strings"
	"testing"
)

func TestImageValuesSeparatePresetsAndKeepCompatibility(t *testing.T) {
	shared := New("field", "presets", "id", "paint", "kind", "style", "description", "Soft watercolor with natural faces", "keywords", []any{"hidden"})
	private := New("field", "presets", "id", "scene", "kind", "scene", "name", "Evening scene")
	catalog := New("recipe", New("default_model", "a"), "models", []any{
		New("id", "a", "name", "A", "defaults", New("presets", []any{New("id", "paint", "strength", 0.7)})),
		New("id", "b", "name", "B"), New("id", "broken", "available", false),
	}, "choices", New("a", []any{shared, private, New("field", "adapters", "id", "raw")}, "b", []any{shared}))
	for _, compact := range []bool{false, true} {
		values := ImageCatalogValues(catalog, compact)
		expected := "paint | Soft watercolor with natural faces"
		if compact {
			expected = "paint | Soft watercolor with"
		}
		if values.Get("IMAGE_STYLE_PRESETS") != expected || values.Get("IMAGE_SCENE_PRESETS") != "scene | Evening scene | a" || values.Get("IMAGE_MODELS") != "a | A\nb | B" || values.Get("IMAGE_DEFAULT_PRESETS") != `[{"id":"paint","strength":0.7}]` || strings.Contains(js(values), "hidden") || strings.Contains(js(values), "raw") {
			t.Fatal(js(values))
		}
	}
}

func TestImageValuesKeepEverySharedPresetOnce(t *testing.T) {
	choices := []any{}
	for i := range 100 {
		choices = append(choices, New("field", "presets", "id", js(i), "description", "A long descriptive preset entry"))
	}
	catalog := New("models", []any{New("id", "a"), New("id", "b")}, "choices", New("a", choices, "b", choices))
	for _, compact := range []bool{false, true} {
		rows := text(ImageCatalogValues(catalog, compact).Get("IMAGE_CONTENT_PRESETS"))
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
