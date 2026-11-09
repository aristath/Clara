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
	catalog, err := h.imageRecipe()
	if err != nil {
		return nil, err
	}
	recipe := objectValue(catalog.Get("recipe"))
	operation := "generate"
	if name == "edit_image" {
		operation = "edit"
	}
	properties := toolProperties(definition)
	if properties == nil || objectValue(properties.Get("model")) == nil {
		return nil, fmt.Errorf("Image playbook has no model parameter schema for %s", name)
	}
	pipelines := objectValue(catalog.Get("pipelines"))
	for _, id := range pipelines.Keys() {
		config := objectValue(objectValue(pipelines.Get(id)).Get("config"))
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
		config := objectValue(objectValue(pipelines.Get(pipelineID)).Get("config"))
		var fields []any
		valid := false
		for _, value := range values(catalog.Get("models")) {
			view := objectValue(value)
			if view.Get("id") == id && view.Get("available") != false {
				fields, valid = values(view.Get("fields")), true
				break
			}
		}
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
