package domains

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"slices"
	"strings"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) mediaGenerationCall(input *j.Object) (reply *j.Object) {
	if err := h.definitions.ObserveDefinitionSources(objectValue(input.Get("definitionSources"))); err != nil {
		return fileReply(nil, err)
	}
	defer func() { reply.Set("definitionSources", wireObject(h.definitions.DefinitionSources())) }()
	switch input.Get("op") {
	case "image-recipe":
		value, err := h.imageRecipe()
		return fileReply(value, err)
	default:
		return j.New("error", "Unknown media generation operation")
	}
}

func (h *Handler) videoRecipe() (*j.Object, error) {
	file, err := h.definitions.ReadDefinitionFile(filepath.Join(h.appRoot, "data/playbooks"), filepath.Join(h.root, "playbooks"), "generate-clara-video", "recipe.json")
	if err != nil {
		return nil, err
	}
	source := []byte(stringValue(file.Get("content")))
	value, err := j.Decode(source)
	if err != nil {
		return nil, err
	}
	recipe := objectValue(value)
	value, err = h.media.Run(media.Record{"op": "video-config"})
	if err != nil {
		return nil, err
	}
	configuration := wireObject(value)
	id := j.String(recipe.Get("default_model"))
	if !objectValue(configuration.Get("models")).Has(id) || !truthy(objectValue(recipe.Get("models")).Get(id)) {
		return nil, errors.New("Video recipe requires a supported default_model and its generation defaults")
	}
	return configuration.Merge(j.New("recipe", recipe, "recipeSha256", fmt.Sprintf("%x", sha256.Sum256(source)))), nil
}

// Catalogs use the definition owner's observed files, just like tool schemas.
// Each read is cached only for this snapshot; later requests see current edits.
func (h *Handler) imageRecipe() (*j.Object, error) {
	return imageRecipe(func(name string) (any, error) {
		return h.playbookJSON("generate-clara-image", name)
	})
}

func imageRecipe(readFile func(string) (any, error)) (*j.Object, error) {
	files := map[string]any{}
	read := func(name string) (any, error) {
		if value, ok := files[name]; ok {
			return value, nil
		}
		value, err := readFile(name)
		if err == nil {
			files[name] = value
		}
		return value, err
	}
	value, err := read("recipe.json")
	if err != nil {
		return nil, err
	}
	recipe := objectValue(value)
	if recipe == nil || objectValue(recipe.Get("pipelines")) == nil || objectValue(recipe.Get("models")) == nil {
		return nil, errors.New("Image recipe requires models and pipelines")
	}
	pipelines, choices := j.New(), j.New()
	warnings, models := []any{}, []any{}
	for _, id := range objectValue(recipe.Get("pipelines")).Keys() {
		definition := objectValue(objectValue(recipe.Get("pipelines")).Get(id))
		value, err := read(stringValue(definition.Get("config")))
		config := objectValue(value)
		if operation, ok := config.Get("operations").(string); ok {
			config.Set("operations", []any{operation})
		}
		if _, ok := config.Get("operations").([]any); err == nil && !ok {
			err = errors.New("Pipeline operations are unavailable")
		}
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("Image pipeline %s needs repair: %v", id, err))
			continue
		}
		pipelines.Set(id, definition.Copy().Merge(j.New("config", config)))
	}
	for _, id := range objectValue(recipe.Get("models")).Keys() {
		model := objectValue(objectValue(recipe.Get("models")).Get(id))
		pipeline := objectValue(pipelines.Get(stringValue(model.Get("pipeline"))))
		unavailable := j.New("id", id, "name", model.Get("name"), "kind", "image", "defaults", j.New(), "fields", []any{}, "references", emptyGenerationReferences(), "available", false)
		if !model.Has("name") {
			unavailable.Del("name")
		}
		if pipeline == nil {
			models = append(models, unavailable)
			continue
		}
		config := objectValue(pipeline.Get("config"))
		fields, modelChoices, err := imageCatalogFields(read, stringValue(model.Get("pipeline")), id, config)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("Image model %s needs repair: %v", id, err))
			models = append(models, unavailable)
			continue
		}
		choices.Set(id, modelChoices)
		defaults := objectValue(config.Get("defaults")).Copy()
		for _, value := range fields {
			key := stringValue(objectValue(value).Get("key"))
			if model.Has(key) {
				defaults.Set(key, model.Get(key))
			}
		}
		operations := values(config.Get("operations"))
		operation := ""
		if len(operations) > 0 {
			operation = stringValue(operations[0])
		}
		defaults = objectValue(normalizeToolArguments(defaults, j.New("type", "object", "properties", objectValue(config.Get("properties")).Get(operation))))
		references := config.Get("references")
		if references == nil {
			references = emptyGenerationReferences()
		}
		view := j.New("id", id, "name", model.Get("name"), "kind", "image", "defaults", defaults, "fields", fields, "references", references, "available", nil)
		if !model.Has("name") {
			view.Del("name")
		}
		models = append(models, view)
	}
	return j.New("recipe", recipe, "pipelines", pipelines, "models", models, "choices", choices, "warnings", warnings), nil
}

func emptyGenerationReferences() *j.Object {
	return j.New("images", 0, "videos", 0, "audios", 0, "total", 0)
}

func imageCatalogFields(read func(string) (any, error), pipeline, model string, config *j.Object) ([]any, []any, error) {
	fields, ok := config.Get("fields").([]any)
	if !ok {
		return nil, nil, errors.New("Pipeline fields are unavailable")
	}
	operations := values(config.Get("operations"))
	operation := ""
	if len(operations) > 0 {
		operation = stringValue(operations[0])
	}
	properties := objectValue(objectValue(config.Get("properties")).Get(operation))
	result, modelChoices := []any{}, []any{}
	for _, value := range fields {
		field := objectValue(value)
		key := stringValue(field.Get("key"))
		property := objectValue(properties.Get(key))
		if property == nil {
			return nil, nil, fmt.Errorf("Image field %s has no property schema", key)
		}
		presentation := field.Without("catalog", "agent")
		if property.Has("type") {
			presentation.Set("type", property.Get("type"))
		}
		for _, bound := range []string{"min", "max", "step"} {
			if !presentation.Has(bound) {
				continue
			}
			number, ok := normalizeToolNumber(presentation.Get(bound)).(float64)
			if !ok || math.IsNaN(number) || math.IsInf(number, 0) {
				return nil, nil, fmt.Errorf("Invalid %s %s", key, bound)
			}
			presentation.Set(bound, number)
		}
		if catalog := stringValue(field.Get("catalog")); catalog != "" {
			value, err := read(catalog)
			if err != nil {
				return nil, nil, err
			}
			entries, ok := value.([]any)
			if !ok {
				return nil, nil, errors.New("Catalog choices are unavailable")
			}
			choices, options, labels, seen := []any{}, []any{}, j.New(), map[string]bool{}
			for _, entry := range entries {
				choice := objectValue(entry)
				models := choice.Get("models")
				compatible := !truthy(models) || slices.Contains(values(models), any(model))
				if names, ok := models.(string); ok {
					compatible = names == "" || strings.Contains(names, model)
				}
				if truthy(choice.Get("pipeline")) && choice.Get("pipeline") != pipeline || !compatible {
					continue
				}
				id := j.String(choice.Get("id"))
				identity := string(j.Encode(choice.Get("id")))
				if !choice.Has("id") {
					identity = "undefined"
				}
				if seen[identity] {
					return nil, nil, errors.New("Duplicate catalog IDs")
				}
				seen[identity] = true
				if field.Get("agent") != false {
					modelChoices = append(modelChoices, choice.Copy().Merge(j.New("field", key)))
				}
				options = append(options, choice.Get("id"))
				if choice.Has("name") {
					labels.Set(id, choice.Get("name"))
				}
				selected := j.New()
				for _, key := range []string{"id", "name", "description", "tags", "kind", "always_load"} {
					if choice.Has(key) {
						selected.Set(key, choice.Get(key))
					}
				}
				strength := choice.Get("strength")
				if strength == nil {
					for _, value := range values(choice.Get("adapters")) {
						if adapter := objectValue(value); adapter.Get("id") == choice.Get("strength_adapter") {
							strength = adapter.Get("strength")
							break
						}
					}
				}
				if strength == nil {
					strength = float64(1)
				}
				selected.Set("strength", j.Number(strength))
				choices = append(choices, selected)
			}
			items := objectValue(property.Get("items"))
			if items.Get("type") == "object" {
				presentation.Set("choices", choices)
				strength := objectValue(objectValue(items.Get("properties")).Get("strength"))
				for _, pair := range [][2]string{{"min", "minimum"}, {"max", "maximum"}} {
					presentation.Del(pair[0])
					if strength.Has(pair[1]) {
						presentation.Set(pair[0], strength.Get(pair[1]))
					}
				}
				presentation.Set("step", .05)
			} else {
				presentation.Set("options", options)
				presentation.Set("optionLabels", labels)
			}
		}
		result = append(result, presentation)
	}
	return result, modelChoices, nil
}
