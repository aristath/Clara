package chatcontext

import (
	"slices"
	"strings"
)

// Image recipe validation and provider ownership remain with the image pipeline.
// This renders its selection data, without querying model availability.
func ImageCatalogContext(catalog *Object, compact bool) string {
	type group struct {
		models  []string
		choices []any
		preset  string
	}
	groups := []*group{}
	byChoices := map[string]*group{}
	models := []string{}
	for _, entry := range array(catalog.Get("models")) {
		model := object(entry)
		if model.Get("available") == false {
			continue
		}
		id := text(model.Get("id"))
		models = append(models, id+": "+text(model.Get("name")))
		choices := array(object(catalog.Get("choices")).Get(id))
		if choices == nil {
			choices = []any{}
		}
		defaultPresets := []string{}
		for _, selection := range array(object(model.Get("defaults")).Get("presets")) {
			defaultPresets = append(defaultPresets, text(object(selection).Get("id")))
		}
		preset := strings.Join(defaultPresets, ", ")
		key := js(choices) + preset
		current := byChoices[key]
		if current == nil {
			current = &group{choices: choices, preset: preset}
			groups = append(groups, current)
			byChoices[key] = current
		}
		current.models = append(current.models, id)
	}
	lines := []string{"# Available image models and presets"}
	defaultModel := text(object(catalog.Get("recipe")).Get("default_model"))
	if compact {
		lines = append(lines, "Default model: "+defaultModel+".", "Compact selection index; labels are shortened. Strengths and triggers are automatic.")
	} else {
		lines = append(lines, "Default model: "+defaultModel+". Models: "+strings.Join(models, "; "))
	}
	for _, current := range groups {
		lines = append(lines, "Compatible models: "+strings.Join(current.models, ", "))
		if current.preset != "" {
			lines = append(lines, "Default presets: "+current.preset+".")
		}
		fields := []string{}
		for _, entry := range current.choices {
			field := text(object(entry).Get("field"))
			if !slices.Contains(fields, field) {
				fields = append(fields, field)
			}
		}
		for _, field := range fields {
			kindOf := func(choice *Object) string {
				if choice.Get("kind") != nil {
					return text(choice.Get("kind"))
				}
				return "content"
			}
			kinds := []string{}
			for _, entry := range current.choices {
				choice := object(entry)
				if choice.Get("field") == field && !slices.Contains(kinds, kindOf(choice)) {
					kinds = append(kinds, kindOf(choice))
				}
			}
			for _, kind := range kinds {
				if field == "presets" {
					lines = append(lines, kind+" presets:")
				} else {
					lines = append(lines, kind+" choices for "+field+":")
				}
				for _, entry := range current.choices {
					choice := object(entry)
					if choice.Get("field") != field || kindOf(choice) != kind {
						continue
					}
					description := choice.Get("description")
					if description == nil {
						description = choice.Get("name")
					}
					body := text(choice.Get("id")) + " | "
					if field == "presets" {
						body += text(description)
					} else if compact {
						words := pattern(`\s+`).Split(text(description), -1)
						if len(words) > 3 {
							words = words[:3]
						}
						body += strings.Join(words, " ")
					} else {
						tags, triggers := []string{}, []string{}
						for _, tag := range array(choice.Get("tags")) {
							tags = append(tags, text(tag))
						}
						for _, trigger := range array(choice.Get("triggers")) {
							triggers = append(triggers, text(trigger))
						}
						body += text(description) + " [" + strings.Join(tags, ", ") + "]"
						if len(triggers) > 0 {
							body += " Trigger: " + strings.Join(triggers, "; ")
						}
					}
					lines = append(lines, body)
				}
			}
		}
	}
	for _, warning := range array(catalog.Get("warnings")) {
		lines = append(lines, text(warning))
	}
	return strings.Join(lines, "\n")
}
