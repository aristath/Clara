package helpers

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

var adapterFilename = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.safetensors$`)

func (h helper) prepareKrea2(request *j.Object, snapshot bool) (any, error) {
	args := object(request.Get("args"))
	recipe := object(request.Get("recipe"))
	pipeline := object(request.Get("pipeline"))
	sources := object(pipeline.Get("sources"))
	v, err := parse(text(sources.Get("krea2.json")))
	if err != nil {
		return nil, err
	}
	config := object(v)
	if config == nil {
		return nil, errors.New("Invalid Krea2 configuration")
	}
	v, err = parse(text(sources.Get("adapters.json")))
	if err != nil {
		return nil, err
	}
	catalog := array(v)
	if saved := object(request.Get("saved")); saved != nil {
		settings := object(saved.Get("settings"))
		out := settings.Copy()
		if weights := object(saved.Get("parameters")).Get("weights"); weights != nil {
			out.Set("weights", weights)
		}
		out.Set("seed", -1)
		parameters := object(saved.Get("parameters")).Copy()
		out.Set("parameters", parameters)
		locked := false
		for _, v := range catalog {
			locked = locked || object(v).Get("always_load") == true
		}
		if locked {
			selected := array(parameters.Get("adapters"))
			adapters, err := resolveKreaAdapters(selected, catalog, out.Get("model_id"), pipeline)
			if err != nil {
				return nil, err
			}
			enabled, styles := []any{}, []any{}
			weights := object(out.Get("weights")).Copy()
			prompt := text(out.Get("prompt"))
			for _, v := range adapters {
				entry := object(v)
				if number(entry.Get("strength")) > 0 {
					enabled = append(enabled, entry)
					if entry.Get("kind") == "style" {
						styles = append(styles, entry)
					}
				}
				if entry.Get("always_load") == true {
					key := "loras/" + text(entry.Get("filename"))
					weights.Set(key, object(config.Get("weights")).Get(key))
					for _, trigger := range flatValues(entry.Get("triggers")) {
						if !nonempty(trigger) {
							return nil, errors.New("Required triggers must be nonempty text")
						}
						if !strings.Contains(prompt, text(trigger)) {
							prompt += "\n\n" + text(trigger)
						}
					}
				}
			}
			out.Merge(j.New("adapters", enabled, "weights", weights, "prompt", prompt))
			parameters.Merge(j.New("adapters", adapters, "styles", styles, "weights", weights))
		}
		return out, nil
	}
	model := fallback(args.Get("model"), recipe.Get("default_model"))
	defaults := object(object(recipe.Get("models")).Get(text(model)))
	global := object(config.Get("defaults"))
	manual := args.Get("adapters")
	if manual == nil && !args.Has("presets") {
		manual = defaults.Get("adapters")
	}
	requested := any([]any{})
	if manual == nil {
		requested = fallback(args.Get("presets"), fallback(defaults.Get("presets"), fallback(global.Get("presets"), []any{})))
	}
	choices, ok := requested.([]any)
	if !ok {
		choices = []any{requested}
	}
	selections := []any{}
	for _, v := range choices {
		choice := object(v)
		if s, ok := v.(string); ok {
			choice = j.New("id", s)
		}
		if choice != nil {
			choice = choice.Copy()
			if choice.Has("strength") {
				strength, e := numeric(choice.Get("strength"), "preset strength", 0, math.Inf(1), false)
				if e != nil {
					return nil, e
				}
				choice.Set("strength", strength)
			}
		}
		selections = append(selections, choice)
	}
	v, err = parse(text(sources.Get("presets.json")))
	if err != nil {
		return nil, err
	}
	presets := []any{}
	// Presets remain ordered, as do their adapters and later duplicate overrides.
	presetCatalog := array(v)
	for _, v := range selections {
		choice := object(v)
		var preset *j.Object
		for _, p := range presetCatalog {
			if object(p).Get("id") == choice.Get("id") {
				preset = object(p)
				break
			}
		}
		if preset == nil {
			id := "undefined"
			if choice.Has("id") {
				id = j.String(choice.Get("id"))
			}
			return nil, fmt.Errorf("Unknown image preset: %s", id)
		}
		presets = append(presets, preset)
	}
	selected := []any{}
	if manual != nil {
		var ok bool
		selected, ok = manual.([]any)
		if !ok {
			return nil, errors.New("adapters must be an ordered array of {id, strength?}; [] disables optional adapters/styles")
		}
	} else {
		for i, v := range presets {
			preset := object(v)
			choices, ok := preset.Get("adapters").([]any)
			if !ok {
				return nil, fmt.Errorf("Invalid adapters for image preset: %s", text(preset.Get("id")))
			}
			for _, v := range choices {
				choice := object(v)
				if s, ok := v.(string); ok {
					choice = j.New("id", s)
				}
				choice = choice.Copy()
				if choice.Get("id") == preset.Get("strength_adapter") {
					if strength := object(selections[i]).Get("strength"); strength != nil {
						choice.Set("strength", strength)
					}
				}
				selected = append(selected, choice)
			}
		}
	}
	adapters, err := resolveKreaAdapters(selected, catalog, model, pipeline)
	if err != nil {
		return nil, err
	}
	if snapshot {
		names := []any{"diffusion_models/" + text(defaults.Get("filename")), "text_encoders/" + text(config.Get("encoder")), "vae/" + text(config.Get("vae"))}
		for _, v := range adapters {
			names = append(names, "loras/"+text(object(v).Get("filename")))
		}
		if request.Get("operation") == "edit" {
			names = append(names, "loras/"+text(config.Get("reid")))
		}
		weightCatalog := object(config.Get("weights"))
		if weightCatalog == nil {
			return nil, errors.New("Invalid Krea2 weight catalog")
		}
		weights := j.New()
		for _, key := range weightCatalog.Keys() {
			if contains(names, key) {
				weights.Set(key, object(config.Get("weights")).Get(key))
			}
		}
		config.Set("weights", weights)
		return sources.Copy().Merge(j.New("adapters.json", string(j.Encode(adapters)), "presets.json", string(j.Encode(presets)), "krea2.json", string(j.Encode(config)))), nil
	}
	if !nonempty(defaults.Get("filename")) {
		return nil, fmt.Errorf("Unknown image model: %s", j.String(model))
	}
	enabled := []any{}
	for _, v := range adapters {
		if number(object(v).Get("strength")) > 0 {
			enabled = append(enabled, v)
		}
	}
	edit := request.Get("operation") == "edit"
	sourceValue, err := parse(envDefault(h.Env, "IMAGE_SOURCE", "null"))
	if err != nil {
		return nil, err
	}
	source := object(sourceValue)
	prompt := text(args.Get("prompt"))
	if edit {
		prompt = text(args.Get("instruction"))
	}
	keywords := []any{}
	for _, v := range presets {
		preset := object(v)
		include := !nonempty(preset.Get("strength_adapter"))
		for _, v := range enabled {
			include = include || object(v).Get("id") == preset.Get("strength_adapter")
		}
		if include {
			keywords = append(keywords, flatValues(preset.Get("keywords"))...)
		}
	}
	triggers := []any{}
	for _, v := range enabled {
		triggers = append(triggers, flatValues(object(v).Get("triggers"))...)
	}
	triggers = append(triggers, keywords...)
	for _, v := range unique(triggers) {
		if !nonempty(v) {
			return nil, errors.New("Required triggers must be nonempty text")
		}
		trigger := text(v)
		if !strings.Contains(prompt, trigger) {
			prompt += "\n\n" + trigger
		}
	}
	dimensions := defaults.Copy()
	if !edit {
		orientation := strings.ToLower(j.Trim(j.String(fallback(args.Get("orientation"), fallback(global.Get("orientation"), "")))))
		sizes := object(config.Get("orientations"))
		dimensions.Merge(object(fallback(sizes.Get(orientation), sizes.Get(text(global.Get("orientation"))))))
	} else {
		if !source.Has("width") || !source.Has("height") || !object(config.Get("limits")).Has("edit_max_edge") {
			return nil, errors.New("Image editing requires source dimensions and its configured edge limit")
		}
		scale := math.Min(1, schemaNumber(object(config.Get("limits")).Get("edit_max_edge"))/math.Max(schemaNumber(source.Get("width")), schemaNumber(source.Get("height"))))
		round := func(v any) float64 { return math.Max(64, math.Floor(schemaNumber(v)*scale/32+.5)*32) }
		dimensions = j.New("width", round(source.Get("width")), "height", round(source.Get("height")))
	}
	field := func(key string, fallback any, min, max float64, integer bool) (float64, error) {
		value := fallback
		if args.Has(key) {
			value = args.Get(key)
		}
		return numeric(value, key, min, max, integer)
	}
	width, err := field("width", dimensions.Get("width"), 64, 4096, true)
	if err != nil {
		return nil, err
	}
	height, err := field("height", dimensions.Get("height"), 64, 4096, true)
	if err != nil {
		return nil, err
	}
	if math.Mod(width, 32) != 0 || math.Mod(height, 32) != 0 {
		return nil, errors.New("Dimensions must be multiples of 32")
	}
	samplers := map[string][]any{}
	for _, v := range array(config.Get("fields")) {
		f := object(v)
		samplers[text(f.Get("key"))] = array(f.Get("options"))
	}
	sampler := fallback(args.Get("sampler"), defaults.Get("sampler"))
	scheduler := fallback(args.Get("scheduler"), defaults.Get("scheduler"))
	if !contains(samplers["sampler"], sampler) || !contains(samplers["scheduler"], scheduler) {
		return nil, errors.New("Unsupported sampler or scheduler")
	}
	filename := j.Trim(text(args.Get("filename")))
	if filename == "" {
		filename = "generated-" + envDefault(h.Env, "RUN_ID", "undefined") + ".png"
		if edit {
			filename = "edited.png"
		}
	}
	steps, err := field("steps", defaults.Get("steps"), 1, 2147483647, true)
	if err != nil {
		return nil, err
	}
	guidance, err := field("guidance", defaults.Get("guidance"), 0, math.MaxFloat64, false)
	if err != nil {
		return nil, err
	}
	seed, err := field("seed", defaults.Get("seed"), -1, 9007199254740991, true)
	if err != nil {
		return nil, err
	}
	result := j.New("operation", request.Get("operation"), "prompt", prompt, "model", defaults.Get("filename"), "model_id", model)
	if edit {
		result.Set("input_path", source.Get("path"))
	}
	result.Merge(j.New("width", width, "height", height, "steps", steps, "guidance", guidance, "seed", seed, "adapters", enabled))
	var reid any
	if edit {
		strength, err := field("reid_strength", global.Get("reid_strength"), 0, math.Inf(1), false)
		if err != nil {
			return nil, err
		}
		result.Set("reid_strength", strength)
		reid = j.New("filename", config.Get("reid"), "strength", strength)
	}
	alt := j.Trim(text(args.Get("alt")))
	if alt == "" {
		alt = filename
	}
	result.Merge(j.New("negative_prompt", fallback(args.Get("negative_prompt"), ""), "sampler", sampler, "scheduler", scheduler, "filename", filename, "alt", alt))
	styles := []any{}
	for _, v := range enabled {
		if object(v).Get("kind") == "style" {
			styles = append(styles, v)
		}
	}
	result.Set("parameters", args.Copy().Merge(j.New("presets", selections, "model", defaults.Get("filename"), "adapters", adapters, "image_recipe", recipe, "image_recipe_sha256", request.Get("recipe_sha256"), "styles", styles, "reid", reid, "sampler", sampler, "scheduler", scheduler)))
	return result, nil
}

func envDefault(env map[string]string, key, value string) string {
	if v, ok := env[key]; ok {
		return v
	}
	return value
}

func resolveKreaAdapters(selected, catalog []any, model any, pipeline *j.Object) ([]any, error) {
	// Required adapters are applied last, so neither a preset nor an explicit
	// empty list or strength override can remove their catalog settings.
	for _, v := range catalog {
		entry := object(v)
		if entry.Get("always_load") == true &&
			(!nonempty(entry.Get("pipeline")) || entry.Get("pipeline") == pipeline.Get("id")) &&
			(entry.Get("models") == nil || contains(array(entry.Get("models")), model)) {
			selected = append(selected, j.New("id", entry.Get("id"), "strength", entry.Get("strength")))
		}
	}
	adapters := []any{}
	for _, v := range selected {
		choice := object(v)
		if s, ok := v.(string); ok {
			choice = j.New("id", s)
		}
		id, ok := choice.Get("id").(string)
		if !ok {
			return nil, errors.New("Each selected adapter needs an id")
		}
		var entry *j.Object
		for _, v := range catalog {
			e := object(v)
			if e.Get("id") == id {
				if entry != nil {
					return nil, fmt.Errorf("Duplicate catalog ID: %s; repair the catalog", id)
				}
				entry = e
			}
		}
		if entry == nil {
			return nil, fmt.Errorf("Unknown adapter: %s", id)
		}
		if (nonempty(entry.Get("pipeline")) && entry.Get("pipeline") != pipeline.Get("id")) || (entry.Get("models") != nil && !contains(array(entry.Get("models")), model)) {
			return nil, fmt.Errorf("Adapter %s is incompatible with model %s", id, j.String(model))
		}
		if !adapterFilename.MatchString(text(entry.Get("filename"))) {
			return nil, fmt.Errorf("Invalid adapter filename: %s", id)
		}
		strength := entry.Get("strength")
		if choice.Has("strength") {
			strength = choice.Get("strength")
		}
		n, err := numeric(strength, "adapter strength", 0, math.Inf(1), false)
		if err != nil {
			return nil, err
		}
		for i, v := range adapters {
			if object(v).Get("id") == id {
				adapters = append(adapters[:i], adapters[i+1:]...)
				break
			}
		}
		adapters = append(adapters, entry.Copy().Merge(j.New("strength", n)))
	}
	return adapters, nil
}
