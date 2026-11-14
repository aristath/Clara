package media

import (
	"errors"
	"fmt"
	"strings"
)

var videoModels = Record{
	"wan-remix":  Record{"model": "wan-remix", "encoder": "wan_remix_umt5_bf16_comfy.safetensors"},
	"minimax-h3": Record{"model": "minimax_h3_ref2va_pruned-Q4_K_M.gguf", "encoder": "qwen3vl_32b_minimax_h3-Q4_K_M.gguf"},
}

var wanOptions = []string{"fps", "frames", "switch_step", "guidance_high", "guidance_low", "shift_high", "shift_low", "tile_size", "tile_overlap", "temporal_size", "temporal_overlap", "sampler_high", "sampler_low", "scheduler_high", "scheduler_low", "tiled_vae"}

// VideoConfig supplies the supported native models and saved option names.
func VideoConfig() Record {
	return Record{"models": cloneRecord(videoModels), "options": append([]string{}, wanOptions...)}
}

// RegenerationInput resolves saved inputs only. The execution host retains the
// actual generation job, providers, cancellation and accepted outcomes.
func RegenerationInput(mime string, provenance Record) (Record, error) {
	p := object(provenance["parameters"])
	if p == nil {
		return nil, errors.New("Saved generation settings are unavailable for this file")
	}
	tool := text(provenance["tool"])
	if strings.HasPrefix(mime, "image/") && (tool == "generate_image" || tool == "edit_image") {
		prompt := text(provenance["prompt"])
		if prompt == "" {
			prompt = text(p["prompt"])
		}
		if trim(prompt) == "" {
			return nil, errors.New("The original image prompt is unavailable")
		}
		key := "prompt"
		if tool == "edit_image" {
			key = "instruction"
		}
		args := Record{key: prompt}
		if id := text(p["image_app_job"]); id != "" {
			args["image_app_job"] = id
		} else {
			model := text(p["model_id"])
			if model == "" {
				return nil, errors.New("The saved image model is unavailable")
			}
			args["model"] = model
			args["seed"] = -1
			for _, key := range []string{"width", "height", "steps", "guidance", "negative_prompt", "sampler", "scheduler", "reid_strength"} {
				if value, present := p[key]; present {
					args[key] = cloneValue(value)
				}
			}
			if raw, present := p["adapters"]; present {
				choices := []any{}
				for _, value := range list(raw) {
					adapter := object(value)
					if text(adapter["id"]) == "" {
						return nil, errors.New("The saved image adapter selection needs repair")
					}
					choices = append(choices, Record{"id": adapter["id"], "strength": adapter["strength"]})
				}
				args["adapters"] = choices
			}
		}
		if tool == "edit_image" {
			source := text(p["input_path"])
			if source == "" {
				return nil, errors.New("The source image is unavailable")
			}
			args["input_path"] = source
		}
		return Record{"name": tool, "args": args}, nil
	}
	if !strings.HasPrefix(mime, "video/") || tool != "generate_video" {
		return nil, errors.New("This file cannot be regenerated")
	}
	model, ok := p["model"].(string)
	if !ok || videoModels[model] == nil {
		return nil, errors.New("The original generation model is unavailable")
	}
	for _, key := range []string{"width", "height", "steps", "guidance"} {
		if !isNumber(p[key]) {
			return nil, fmt.Errorf("Saved %s is unavailable", key)
		}
	}
	prompt, ok := p["prompt"].(string)
	if !ok || trim(prompt) == "" {
		return nil, errors.New("The original generation prompt is unavailable")
	}
	args := Record{"model": model, "prompt": prompt, "seed": -1}
	keys := append([]string{"width", "height", "steps", "guidance", "negative_prompt", "sampler", "scheduler", "duration_seconds", "include_audio", "include_reference_video_audio", "reference_image_size", "start_frame", "end_frame", "reference_images", "reference_videos", "reference_audios"}, wanOptions...)
	for _, key := range keys {
		if value, exists := p[key]; exists {
			args[key] = cloneValue(value)
		}
	}
	if !numberType(p["duration_seconds"]) {
		return nil, errors.New("Saved video duration is unavailable")
	}
	if _, ok := p["start_frame"].(string); model == "wan-remix" && !ok {
		return nil, errors.New("The saved starting frame is unavailable")
	}
	count := 0
	for _, key := range []string{"start_frame", "end_frame"} {
		if _, ok := p[key].(string); ok {
			count++
		}
	}
	for _, key := range []string{"reference_images", "reference_videos", "reference_audios"} {
		count += len(list(p[key]))
	}
	if refs, ok := p["references"].([]any); ok && len(refs) != count {
		return nil, errors.New("The original reference inputs are unavailable")
	}
	return Record{"name": "generate_video", "args": args}, nil
}
