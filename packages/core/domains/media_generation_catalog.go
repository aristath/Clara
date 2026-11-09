package domains

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aristath/go-playbook-runtime/helpers"
	j "github.com/aristath/go-storage/jsonvalue"
)

var generationLabels = map[string]string{
	"width": "Width", "height": "Height", "steps": "Steps", "guidance": "Guidance", "seed": "Seed", "negative_prompt": "Negative prompt", "sampler": "Sampler", "scheduler": "Scheduler", "duration_seconds": "Duration (seconds)", "fps": "Frames per second", "frames": "Exact frame count", "include_audio": "Generate audio", "include_reference_video_audio": "Keep reference video audio", "reference_image_size": "Reference image sizing", "tiled_vae": "Tiled decoding", "switch_step": "High/low transition step", "guidance_high": "High-noise guidance", "guidance_low": "Low-noise guidance", "shift_high": "High-noise shift", "shift_low": "Low-noise shift", "sampler_high": "High-noise sampler", "sampler_low": "Low-noise sampler", "scheduler_high": "High-noise scheduler", "scheduler_low": "Low-noise scheduler", "tile_size": "Tile size", "tile_overlap": "Tile overlap", "temporal_size": "Temporal tile size", "temporal_overlap": "Temporal overlap",
}

func generationVideoFields(id string, schema *j.Object, samplers, schedulers, wanOptions []any) []any {
	wan := id == "wan-remix"
	keys := []any{"width", "height", "steps", "guidance", "seed", "negative_prompt", "sampler", "scheduler", "duration_seconds"}
	if wan {
		keys = append(keys, wanOptions...)
	} else {
		keys = append(keys, "include_audio", "include_reference_video_audio", "reference_image_size")
	}
	seen, result := map[string]bool{}, []any{}
	for _, value := range keys {
		key := stringValue(value)
		if seen[key] {
			continue
		}
		seen[key] = true
		property := objectValue(schema.Get(key))
		label := generationLabels[key]
		if label == "" {
			label = strings.ReplaceAll(key, "_", " ")
		}
		kind := property.Get("type")
		if kind == nil {
			kind = "string"
		}
		field := j.New("key", key, "label", label, "type", kind)
		for _, pair := range [][2]string{{"minimum", "min"}, {"maximum", "max"}} {
			if _, ok := property.Get(pair[0]).(float64); ok {
				field.Set(pair[1], property.Get(pair[0]))
			}
		}
		if options, ok := property.Get("enum").([]any); ok {
			field.Set("options", options)
		}
		if strings.HasPrefix(key, "sampler") && len(samplers) > 0 {
			field.Set("options", samplers)
		}
		if strings.HasPrefix(key, "scheduler") && len(schedulers) > 0 {
			field.Set("options", schedulers)
		}
		switch key {
		case "width", "height":
			step := 32
			if wan {
				step = 16
			}
			field.Merge(j.New("min", step, "max", 16384, "step", step))
		case "seed":
			field.Merge(j.New("min", -1, "max", 9007199254740991))
		case "steps":
			minimum := 1
			if wan {
				minimum = 2
			}
			field.Set("min", minimum)
		case "guidance":
			field.Set("min", 0)
		case "duration_seconds":
			minimum, maximum := 1.0, 15.0
			if wan {
				minimum, maximum = .001, 10000
			}
			field.Merge(j.New("min", minimum, "max", maximum, "step", .25))
		case "frames":
			field.Set("description", "Optional. Overrides duration; WAN requires 4k+1 frames.")
		}
		result = append(result, field)
	}
	return result
}

func (x *executionRuntime) imageAvailability(ctx context.Context, user string, input, catalog *j.Object) (*j.Object, error) {
	h := x.handler
	definition, err := h.toolPlaybook(input, "generate-clara-image")
	if err != nil {
		return nil, err
	}
	directory := stringValue(definition.Get("playbookDir"))
	if directory == "" {
		return nil, errors.New("Image playbook is unavailable")
	}
	if err := h.rememberObservations(x.host.ObservationContext()); err != nil {
		return nil, err
	}
	job := j.New("id", "media-catalog:"+stringValue(input.Get("callId")), "direct", true, "owner", j.New("userId", user))
	ready, warnings := j.New(), values(catalog.Get("warnings"))
	for _, id := range objectValue(catalog.Get("pipelines")).Keys() {
		pipeline := objectValue(objectValue(catalog.Get("pipelines")).Get(id))
		if !truthy(pipeline.Get("describe")) {
			continue
		}
		models := j.New()
		for _, name := range objectValue(objectValue(catalog.Get("recipe")).Get("models")).Keys() {
			model := objectValue(objectValue(objectValue(catalog.Get("recipe")).Get("models")).Get(name))
			if model.Get("pipeline") == id {
				models.Set(name, model)
			}
		}
		command, failure := helpers.ScriptCommand(filepath.Join(directory, stringValue(pipeline.Get("describe"))))
		if failure == nil {
			command.Cwd, command.Timeout, command.Env = h.appRoot, 4*time.Second, map[string]any{"OPERATION": "describe", "IMAGE_MODELS": string(j.Encode(models))}
			result, err := x.generationProcess(ctx, job, "availability:"+id, command)
			failure = err
			if failure == nil && (result.ExitCode == nil || *result.ExitCode != 0) {
				message := string(result.Stderr)
				if message == "" {
					message = "Image pipeline readiness could not be checked"
				}
				failure = errors.New(message)
			}
			if failure == nil {
				value, err := j.Decode(result.Stdout)
				failure = err
				if object := objectValue(value); failure == nil && object != nil {
					ready.Merge(object)
				}
			}
		}
		if failure != nil {
			warnings = append(warnings, fmt.Sprintf("Image pipeline %s availability could not be checked: %v", id, failure))
		}
	}
	catalog.Set("warnings", warnings)
	if err := x.acknowledgeProviders(x.host.ObservationContext(), job); err != nil {
		return nil, err
	}
	return ready, nil
}

// Presentation consumes the same observed recipes and tool schema as execution.
// Capability reads are supplied separately so predecessor comparisons never run
// real providers or duplicate generation effects.
func generationCatalog(image, video, schema, health, availability *j.Object, videoAvailable bool) *j.Object {
	models := []any{}
	for _, value := range values(image.Get("models")) {
		model := objectValue(value)
		definition := objectValue(objectValue(objectValue(image.Get("recipe")).Get("models")).Get(stringValue(model.Get("id"))))
		pipeline := objectValue(objectValue(image.Get("pipelines")).Get(stringValue(definition.Get("pipeline"))))
		if pipeline != nil && !slices.Contains(values(objectValue(pipeline.Get("config")).Get("operations")), any("generate")) {
			continue
		}
		if model.Get("available") != false && availability.Has(stringValue(model.Get("id"))) && availability.Get(stringValue(model.Get("id"))) != nil {
			model.Set("available", availability.Get(stringValue(model.Get("id"))))
		}
		models = append(models, model)
	}
	for _, id := range objectValue(video.Get("models")).Keys() {
		live := objectValue(objectValue(health.Get("models")).Get(id))
		defaults := objectValue(objectValue(video.Get("recipe")).Ensure("models").Get(id)).Copy()
		wan, name := id == "wan-remix", "MiniMax H3"
		refs := j.New("images", 9, "videos", 3, "audios", 3, "total", 12, "startFrame", false, "endFrame", false)
		if wan {
			name = "WAN Remix"
			frames, fps := defaults.Get("frames"), defaults.Get("fps")
			if frames == nil {
				frames = float64(49)
			}
			if fps == nil {
				fps = float64(16)
			}
			numerator, denominator := contextNumber(j.Number(frames)), contextNumber(j.Number(fps))
			defaults.Set("duration_seconds", numerator/denominator)
			defaults.Del("frames")
			refs = j.New("images", 0, "videos", 0, "audios", 0, "total", 2, "startFrame", true, "endFrame", true)
		}
		samplers, schedulers := live.Get("samplers"), live.Get("schedulers")
		if samplers == nil {
			samplers = objectValue(health.Get("capabilities")).Get("samplers")
		}
		if schedulers == nil {
			schedulers = objectValue(health.Get("capabilities")).Get("schedulers")
		}
		var available any
		if videoAvailable {
			available = live != nil && live.Get("ready") != false
		}
		models = append(models, j.New("id", id, "name", name, "kind", "video", "defaults", defaults, "fields", generationVideoFields(id, schema, values(samplers), values(schedulers), values(video.Get("options"))), "references", refs, "available", available))
	}
	return j.New("models", models, "defaults", j.New("image", objectValue(image.Get("recipe")).Get("default_model"), "video", objectValue(video.Get("recipe")).Get("default_model")), "warnings", image.Get("warnings"))
}

func (h *Handler) generationCatalog(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	image, err := h.imageRecipe()
	if err != nil {
		return nil, err
	}
	video, err := h.videoRecipe()
	if err != nil {
		return nil, err
	}
	definition, err := toolInvocationResult(h.toolRegistry(j.New("op", "definition", "name", "generate_video", "user", user, "source", input.Get("source"))))
	if err != nil {
		return nil, err
	}
	provider, err := h.videoProvider()
	if err != nil {
		return nil, err
	}
	probe, cancel := context.WithTimeout(ctx, 4*time.Second)
	status, data, failure := provider.request(probe, "/health", nil)
	cancel()
	var health *j.Object
	if failure == nil && status >= 200 && status < 300 {
		value, err := j.Decode(data)
		health, failure = objectValue(value), err
	} else if failure == nil {
		failure = fmt.Errorf("HTTP %d", status)
	}
	if failure != nil {
		image.Set("warnings", append(values(image.Get("warnings")), "Video service availability could not be checked."))
	}
	x, err := h.executionOwner(ctx, input)
	availability := j.New()
	if err == nil {
		availability, err = x.imageAvailability(ctx, user, input, image)
	}
	if err != nil {
		image.Set("warnings", append(values(image.Get("warnings")), "Image pipeline availability could not be checked."))
	}
	return generationCatalog(image, video, toolProperties(objectValue(definition)), health, availability, failure == nil), nil
}
