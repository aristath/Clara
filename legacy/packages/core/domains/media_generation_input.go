package domains

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

var generationRequestID = regexp.MustCompile(`(?i)^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func validGenerationRequestID(value any) bool {
	id, ok := value.(string)
	return ok && generationRequestID.MatchString(id)
}

func generationNumber(value any, field *j.Object, integer bool) bool {
	n, ok := value.(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) || integer && (math.Trunc(n) != n || math.Abs(n) > 9007199254740991) {
		return false
	}
	return (!field.Has("min") || n >= contextNumber(field.Get("min"))) && (!field.Has("max") || n <= contextNumber(field.Get("max")))
}

func generationOption(raw any, field *j.Object) (any, error) {
	value, kind := raw, stringValue(field.Get("type"))
	invalid := fmt.Errorf("Invalid %s", strings.ToLower(stringValue(field.Get("label"))))
	switch kind {
	case "number", "integer":
		value = normalizeToolNumber(raw)
		if !generationNumber(value, field, kind == "integer") {
			return nil, invalid
		}
	case "array":
		rows, ok := raw.([]any)
		if !ok {
			return nil, invalid
		}
		choices, selected, seen := values(field.Get("choices")), []any{}, map[any]bool{}
		for _, item := range rows {
			if !truthy(field.Get("choices")) {
				text, ok := item.(string)
				if !ok || !slices.Contains(values(field.Get("options")), any(text)) {
					return nil, invalid
				}
			} else {
				choice := objectValue(item)
				if choice == nil {
					return nil, invalid
				}
				if choice.Has("strength") {
					choice = choice.Copy().Merge(j.New("strength", normalizeToolNumber(choice.Get("strength"))))
					item = choice
				}
				for _, key := range choice.Keys() {
					if key != "id" && key != "strength" {
						return nil, invalid
					}
				}
				id, ok := choice.Get("id").(string)
				known := false
				for _, entry := range choices {
					known = known || objectValue(entry).Get("id") == id
				}
				if !ok || !known || choice.Has("strength") && !generationNumber(choice.Get("strength"), field, false) {
					return nil, invalid
				}
			}
			// JavaScript Set preserves distinct object selections and removes only
			// repeated scalar values. Do not silently merge ordered adapter entries.
			if !seen[item] {
				selected = append(selected, item)
				seen[item] = true
			}
		}
		value = selected
	case "boolean":
		value = normalizeToolBoolean(raw)
		if _, ok := value.(bool); !ok {
			return nil, invalid
		}
	case "string":
		if _, ok := raw.(string); !ok {
			return nil, invalid
		}
	case "object":
		if raw != nil && objectValue(raw) == nil {
			if _, ok := raw.([]any); !ok {
				return nil, invalid
			}
		}
	default:
		return nil, invalid
	}
	if kind != "array" && truthy(field.Get("options")) && !slices.Contains(values(field.Get("options")), any(j.String(value))) {
		return nil, fmt.Errorf("Unsupported %s", strings.ToLower(stringValue(field.Get("label"))))
	}
	key := field.Get("key")
	if key == "width" || key == "height" {
		step := field.Get("step")
		if step == nil {
			step = float64(1)
		}
		if truthy(math.Mod(contextNumber(value), contextNumber(step))) {
			return nil, fmt.Errorf("%s must be a multiple of %s", j.String(field.Get("label")), j.String(field.Get("step")))
		}
	}
	return value, nil
}

func generationEnvelope(input *j.Object) error {
	if !validGenerationRequestID(input.Get("requestId")) {
		return errors.New("A valid request ID is required")
	}
	kind, prompt := stringValue(input.Get("kind")), input.Get("prompt")
	text, ok := prompt.(string)
	if kind != "image" && kind != "video" || !ok || j.Trim(text) == "" || len(j.CodeUnits(text)) > 16000 {
		return errors.New("Enter a prompt of at most 16000 characters")
	}
	return nil
}

func generationArguments(input, catalog *j.Object, asset func(string) (*j.Object, error)) (string, *j.Object, error) {
	if err := generationEnvelope(input); err != nil {
		return "", nil, err
	}
	kind, prompt := stringValue(input.Get("kind")), input.Get("prompt")
	var model *j.Object
	for _, value := range values(catalog.Get("models")) {
		row := objectValue(value)
		if row.Get("id") == input.Get("model") && row.Get("kind") == kind {
			model = row
			break
		}
	}
	if model == nil {
		return "", nil, errors.New("Select a supported model")
	}
	parameters := objectValue(input.Get("parameters"))
	if parameters == nil {
		return "", nil, errors.New("Invalid generation options")
	}
	args := j.New("model", model.Get("id"), "prompt", prompt)
	for _, key := range parameters.Keys() {
		var field *j.Object
		for _, value := range values(model.Get("fields")) {
			if objectValue(value).Get("key") == key {
				field = objectValue(value)
				break
			}
		}
		if field == nil {
			return "", nil, fmt.Errorf("Unsupported option: %s", key)
		}
		value, err := generationOption(parameters.Get(key), field)
		if err != nil {
			return "", nil, err
		}
		args.Set(key, value)
	}
	refs := objectValue(input.Get("references"))
	if input.Has("references") && refs == nil {
		return "", nil, errors.New("Invalid reference files")
	}
	for _, key := range refs.Keys() {
		if !slices.Contains([]string{"images", "videos", "audios", "startFrame", "endFrame"}, key) {
			return "", nil, errors.New("Invalid reference files")
		}
	}
	limits := objectValue(model.Get("references"))
	owned := func(raw any, present bool, kind string, maximum int) ([]any, error) {
		if !present {
			return []any{}, nil
		}
		ids, ok := raw.([]any)
		invalid := fmt.Errorf("Choose at most %d %s references", maximum, kind)
		if !ok || len(ids) > maximum {
			return nil, invalid
		}
		for _, value := range ids {
			if _, ok := value.(string); !ok {
				return nil, invalid
			}
		}
		for _, value := range ids {
			record, err := asset(value.(string))
			if err != nil {
				return nil, err
			}
			if !strings.HasPrefix(stringValue(record.Get("mimeType")), kind+"/") {
				return nil, fmt.Errorf("Reference %s not found", kind)
			}
		}
		return ids, nil
	}
	images, err := owned(refs.Get("images"), refs.Has("images"), "image", int(contextNumber(limits.Get("images"))))
	if err != nil {
		return "", nil, err
	}
	videos, err := owned(refs.Get("videos"), refs.Has("videos"), "video", int(contextNumber(limits.Get("videos"))))
	if err != nil {
		return "", nil, err
	}
	audios, err := owned(refs.Get("audios"), refs.Has("audios"), "audio", int(contextNumber(limits.Get("audios"))))
	if err != nil {
		return "", nil, err
	}
	if len(images)+len(videos)+len(audios) > int(contextNumber(limits.Get("total"))) {
		return "", nil, fmt.Errorf("Choose at most %s reference files", j.String(limits.Get("total")))
	}
	name := "generate_image"
	if kind == "image" {
		if truthy(refs.Get("startFrame")) || truthy(refs.Get("endFrame")) {
			return "", nil, errors.New("Image editing uses a reference image, not video endpoints")
		}
		if len(images) > 0 {
			name = "edit_image"
			args.Del("prompt")
			args.Set("instruction", prompt)
			args.Set("input_path", images[0])
		}
	} else {
		name = "generate_video"
		if truthy(limits.Get("startFrame")) {
			if !truthy(refs.Get("startFrame")) {
				return "", nil, errors.New("WAN Remix needs a starting image")
			}
			for _, pair := range [][2]string{{"startFrame", "start_frame"}, {"endFrame", "end_frame"}} {
				if !truthy(refs.Get(pair[0])) {
					continue
				}
				ids, err := owned([]any{refs.Get(pair[0])}, true, "image", 1)
				if err != nil {
					return "", nil, err
				}
				args.Set(pair[1], ids[0])
			}
		} else {
			if truthy(refs.Get("startFrame")) || truthy(refs.Get("endFrame")) {
				return "", nil, errors.New("This model uses reference images instead of start/end frames")
			}
			if len(images) > 0 {
				args.Set("reference_images", images)
			}
			if len(videos) > 0 {
				args.Set("reference_videos", videos)
			}
			if len(audios) > 0 {
				args.Set("reference_audios", audios)
			}
		}
	}
	return name, args, nil
}

func (h *Handler) prepareGeneration(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	request := objectValue(input.Get("request"))
	if err := generationEnvelope(request); err != nil {
		return nil, err
	}
	catalog, err := h.generationCatalog(ctx, user, input)
	if err != nil {
		return nil, err
	}
	name, args, err := generationArguments(request, catalog, func(id string) (*j.Object, error) {
		value, err := h.mediaRun(ctx, user, "asset", media.Record{"id": id})
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		return objectValue(orderedMedia(value)), nil
	})
	if err != nil {
		return nil, err
	}
	return j.New("name", name, "args", args), nil
}
