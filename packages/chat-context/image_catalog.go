package chatcontext

import "strings"

// ImageCatalogValues supplies data only. Editable CONTEXT templates own its
// headings, instructions and placement; raw adapter controls stay in the editor.
func ImageCatalogValues(catalog *Object, compact bool) *Object {
	result := New("IMAGE_AVAILABLE", false, "IMAGE_MODELS", "", "IMAGE_DEFAULT_MODEL", "", "IMAGE_DEFAULT_PRESETS", "", "IMAGE_STYLE_PRESETS", "", "IMAGE_CONTENT_PRESETS", "", "IMAGE_SCENE_PRESETS", "")
	type preset struct {
		choice *Object
		models []string
	}
	presets := []*preset{}
	byChoice := map[string]*preset{}
	models := []string{}
	defaultModel := text(object(catalog.Get("recipe")).Get("default_model"))
	for _, entry := range array(catalog.Get("models")) {
		model := object(entry)
		if model.Get("available") == false {
			continue
		}
		id := text(model.Get("id"))
		models = append(models, id+" | "+text(model.Get("name")))
		if id == defaultModel {
			result.Set("IMAGE_DEFAULT_MODEL", id)
			if selections := array(object(model.Get("defaults")).Get("presets")); selections != nil {
				result.Set("IMAGE_DEFAULT_PRESETS", js(selections))
			}
		}
		for _, value := range array(object(catalog.Get("choices")).Get(id)) {
			choice := object(value)
			if choice.Get("field") != "presets" {
				continue
			}
			key := js(choice)
			current := byChoice[key]
			if current == nil {
				current = &preset{choice: choice}
				presets = append(presets, current)
				byChoice[key] = current
			}
			current.models = append(current.models, id)
		}
	}
	result.Set("IMAGE_AVAILABLE", len(models) > 0)
	result.Set("IMAGE_MODELS", strings.Join(models, "\n"))
	rows := map[string][]string{}
	for _, entry := range presets {
		choice := entry.choice
		description := text(choice.Get("description"))
		if description == "" {
			description = text(choice.Get("name"))
		}
		if compact {
			words := strings.Fields(description)
			if len(words) > 3 {
				words = words[:3]
			}
			description = strings.Join(words, " ")
		}
		row := text(choice.Get("id")) + " | " + description
		if len(entry.models) < len(models) {
			row += " | " + strings.Join(entry.models, ", ")
		}
		key := "IMAGE_CONTENT_PRESETS"
		switch choice.Get("kind") {
		case "style":
			key = "IMAGE_STYLE_PRESETS"
		case "scene":
			key = "IMAGE_SCENE_PRESETS"
		}
		rows[key] = append(rows[key], row)
	}
	for _, key := range []string{"IMAGE_STYLE_PRESETS", "IMAGE_CONTENT_PRESETS", "IMAGE_SCENE_PRESETS"} {
		result.Set(key, strings.Join(rows[key], "\n"))
	}
	return result
}
