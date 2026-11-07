package domains

import (
	"fmt"
	"path/filepath"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

func arrayValue(value any) []any { values, _ := value.([]any); return values }

func (h *Handler) playbookJSON(folder, name string) (any, error) {
	file, err := h.definitions.ReadDefinitionFile(filepath.Join(h.appRoot, "data/playbooks"), filepath.Join(h.root, "playbooks"), folder, name)
	if err != nil {
		return nil, err
	}
	return j.Decode([]byte(stringValue(file.Get("content"))))
}

func (h *Handler) playbookToolDefinition(folder, name string) (*j.Object, error) {
	value, err := h.playbookJSON(folder, "tools.json")
	if err != nil {
		return nil, err
	}
	definition := objectValue(objectValue(value).Get(name))
	if definition.Get("type") != "function" || objectValue(definition.Get("function")).Get("name") != name {
		kind := "Image"
		if folder == "generate-clara-video" {
			kind = "Video"
		}
		return nil, fmt.Errorf("%s playbook has no %s tool definition", kind, name)
	}
	if folder == "generate-clara-video" {
		return definition, nil
	}
	value, err = h.playbookJSON(folder, "recipe.json")
	if err != nil {
		return nil, err
	}
	recipe := objectValue(value)
	operation := "generate"
	if name == "edit_image" {
		operation = "edit"
	}
	properties := toolProperties(definition)
	if properties == nil || objectValue(properties.Get("model")) == nil {
		return nil, fmt.Errorf("Image playbook has no model parameter schema for %s", name)
	}
	pipelines := j.New()
	for _, id := range objectValue(recipe.Get("pipelines")).Keys() {
		pipeline := objectValue(objectValue(recipe.Get("pipelines")).Get(id))
		value, err := h.playbookJSON(folder, stringValue(pipeline.Get("config")))
		if err != nil {
			continue // One damaged pipeline does not hide healthy models.
		}
		config := objectValue(value)
		if operations, ok := config.Get("operations").(string); ok {
			config.Set("operations", []any{operations})
		}
		if _, ok := config.Get("operations").([]any); !ok {
			continue
		}
		pipelines.Set(id, config)
		if slices.Contains(arrayValue(config.Get("operations")), any(operation)) {
			properties.Merge(objectValue(objectValue(config.Get("properties")).Get(operation)))
			for _, value := range arrayValue(config.Get("fields")) {
				field := objectValue(value)
				if field.Get("agent") == false {
					properties.Del(stringValue(field.Get("key")))
				}
			}
		}
	}
	modelIDs := []any{}
	models := objectValue(recipe.Get("models"))
	for _, id := range models.Keys() {
		model := objectValue(models.Get(id))
		pipelineID := stringValue(model.Get("pipeline"))
		config := objectValue(pipelines.Get(pipelineID))
		fields, valid := h.imageDefinitionFields(folder, pipelineID, id, config)
		if !valid {
			continue
		}
		if slices.Contains(arrayValue(config.Get("operations")), any(operation)) {
			modelIDs = append(modelIDs, id)
		}
		for _, value := range fields {
			field := objectValue(value)
			property := objectValue(properties.Get(stringValue(field.Get("key"))))
			if property == nil {
				continue
			}
			if field.Get("type") == "number" || field.Get("type") == "integer" {
				for _, pair := range [][2]string{{"min", "minimum"}, {"max", "maximum"}} {
					if field.Has(pair[0]) {
						property.Set(pair[1], field.Get(pair[0]))
					}
				}
			}
			if field.Has("options") {
				if field.Get("type") == "array" {
					property.Ensure("items").Set("enum", field.Get("options"))
				} else {
					property.Set("enum", field.Get("options"))
				}
			}
		}
	}
	model := properties.Ensure("model")
	if len(modelIDs) > 0 {
		model.Set("enum", modelIDs)
	} else {
		model.Del("enum")
	}
	return definition, nil
}

// Only model-field presentation needed by the tools is materialized here. The
// generation recipe and provider execution remain with their M4 owner.
func (h *Handler) imageDefinitionFields(folder, pipeline, model string, config *j.Object) ([]any, bool) {
	operations := arrayValue(config.Get("operations"))
	fields, ok := config.Get("fields").([]any)
	if !ok || len(operations) == 0 {
		return nil, false
	}
	properties := objectValue(objectValue(config.Get("properties")).Get(stringValue(operations[0])))
	result := []any{}
	for _, value := range fields {
		field := objectValue(value).Copy()
		property := objectValue(properties.Get(stringValue(field.Get("key"))))
		if property == nil {
			return nil, false
		}
		field.Set("type", property.Get("type"))
		for _, bound := range []string{"min", "max", "step"} {
			if field.Has(bound) {
				number, ok := normalizeToolNumber(field.Get(bound)).(float64)
				if !ok || !matchesToolSchema(number, j.New("type", "number"), nil, 0) {
					return nil, false
				}
				field.Set(bound, number)
			}
		}
		if catalog := stringValue(field.Get("catalog")); catalog != "" {
			value, err := h.playbookJSON(folder, catalog)
			choices, ok := value.([]any)
			if err != nil || !ok {
				return nil, false
			}
			names, options := map[string]bool{}, []any{}
			for _, value := range choices {
				choice := objectValue(value)
				if selected := stringValue(choice.Get("pipeline")); selected != "" && selected != pipeline {
					continue
				}
				if selected, ok := choice.Get("models").([]any); ok && !slices.Contains(selected, any(model)) {
					continue
				}
				id := stringValue(choice.Get("id"))
				if names[id] {
					return nil, false
				}
				names[id] = true
				options = append(options, choice.Get("id"))
			}
			items := objectValue(property.Get("items"))
			if items.Get("type") == "object" {
				strength := objectValue(objectValue(items.Get("properties")).Get("strength"))
				for _, pair := range [][2]string{{"min", "minimum"}, {"max", "maximum"}} {
					field.Del(pair[0])
					if strength.Has(pair[1]) {
						field.Set(pair[0], strength.Get(pair[1]))
					}
				}
			} else {
				field.Set("options", options)
			}
		}
		result = append(result, field)
	}
	return result, true
}
