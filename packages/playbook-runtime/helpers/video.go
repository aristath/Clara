package helpers

import (
	"crypto/rand"
	"errors"
	"fmt"
	"math"
	"math/big"
	"strings"

	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

var wanKeys = strings.Fields("start_frame end_frame fps frames switch_step guidance_high guidance_low shift_high shift_low sampler_high sampler_low scheduler_high scheduler_low tiled_vae tile_size tile_overlap temporal_size temporal_overlap")
var minimaxKeys = strings.Fields("reference_images reference_videos reference_audios include_reference_video_audio reference_image_size")

func (h helper) video() (any, error) {
	switch h.Env["OPERATION"] {
	case "prepare":
		data, err := storage.ReadFile(h.definition("recipe.json"))
		if err != nil {
			return nil, err
		}
		v, err := j.Decode(data)
		if err != nil {
			return nil, err
		}
		recipe := object(v)
		v, err = read(h.definition("tools.json"))
		if err != nil {
			return nil, err
		}
		schema := object(object(object(object(v).Get("generate_video")).Get("function")).Get("parameters"))
		schema = object(schema.Get("properties"))
		args, err := inputArguments(schema, h.Env, true)
		if err != nil {
			return nil, err
		}
		if !nonempty(args.Get("prompt")) {
			return nil, errors.New("Video prompt must not be empty")
		}
		model := fallback(args.Get("model"), recipe.Get("default_model"))
		defaults := object(object(recipe.Get("models")).Get(text(model)))
		if defaults == nil {
			return nil, fmt.Errorf("Unknown video model: %s", j.String(model))
		}
		settings := defaults.Copy().Merge(args).Merge(j.New("model", model))
		for _, key := range []string{"width", "height", "steps", "guidance", "seed", "include_audio"} {
			if !settings.Has(key) {
				return nil, fmt.Errorf("Video recipe requires %s for %s", key, j.String(model))
			}
		}
		for _, key := range settings.Keys() {
			property := object(schema.Get(key))
			if property == nil {
				return nil, fmt.Errorf("Unsupported video option: %s", key)
			}
			value := settings.Get(key)
			valid := true
			switch property.Get("type") {
			case "integer", "number":
				n := number(value)
				valid = !math.IsNaN(n) && !math.IsInf(n, 0) && (property.Get("type") != "integer" || j.SafeInteger(n)) && (!property.Has("minimum") || !(n < schemaNumber(property.Get("minimum")))) && (!property.Has("maximum") || !(n > schemaNumber(property.Get("maximum"))))
			case "array":
				a, ok := value.([]any)
				valid = ok && (!property.Has("maxItems") || !(float64(len(a)) > schemaNumber(property.Get("maxItems"))))
				for _, v := range a {
					valid = valid && nonempty(v)
				}
			case "object":
				valid = object(value) != nil
			case "boolean":
				_, valid = value.(bool)
			case "string":
				_, valid = value.(string)
				valid = valid && (key == "negative_prompt" || nonempty(value))
			default:
				valid = false
			}
			if !valid || (property.Get("enum") != nil && !contains(array(property.Get("enum")), value)) {
				return nil, fmt.Errorf("Invalid %s", key)
			}
		}
		wan := model == "wan-remix"
		multiple := 32.
		if wan {
			multiple = 16
		}
		for _, key := range []string{"width", "height"} {
			if math.Mod(number(settings.Get(key)), multiple) != 0 {
				return nil, fmt.Errorf("%s must be a multiple of %g", key, multiple)
			}
		}
		forbidden := wanKeys
		required := "WAN"
		if wan {
			forbidden = minimaxKeys
			required = "MiniMax"
		}
		for _, key := range forbidden {
			if args.Has(key) {
				return nil, fmt.Errorf("%s requires %s", key, required)
			}
		}
		if wan {
			if settings.Get("include_audio") != false {
				return nil, errors.New("WAN has no audio output")
			}
			if number(settings.Get("steps")) < 2 {
				return nil, errors.New("WAN requires at least two steps")
			}
			fps := number(settings.Get("fps"))
			frames := settings.Get("frames")
			if args.Has("duration_seconds") {
				frames = math.Max(1, math.Floor((number(args.Get("duration_seconds"))*fps-1)/4+.5)*4+1)
			}
			if args.Has("frames") {
				frames = args.Get("frames")
			}
			n := number(frames)
			if math.IsNaN(n) || math.Trunc(n) != n || n < 1 || n > 16381 || math.Mod(n, 4) != 1 {
				return nil, errors.New("WAN frames must be 4k+1")
			}
			settings.Set("frames", n)
			settings.Set("duration_seconds", n/fps)
			if settings.Get("switch_step") == nil {
				settings.Set("switch_step", math.Floor(number(settings.Get("steps"))/2))
			}
			if number(settings.Get("switch_step")) >= number(settings.Get("steps")) {
				return nil, errors.New("Invalid switch_step")
			}
			if number(settings.Get("tile_overlap")) >= number(settings.Get("tile_size")) || number(settings.Get("temporal_overlap")) >= number(settings.Get("temporal_size")) {
				return nil, errors.New("VAE overlap must be smaller than tile size")
			}
		} else {
			d := number(settings.Get("duration_seconds"))
			if d < 1 || d > 15 || math.Abs(d*24-math.Floor(d*24+.5)) > 1e-6 {
				return nil, errors.New("MiniMax duration must be 1-15 seconds in whole 24fps frames")
			}
			total := 0
			for _, key := range []string{"reference_images", "reference_videos", "reference_audios"} {
				total += len(array(settings.Get(key)))
			}
			if total > 12 {
				return nil, errors.New("MiniMax supports at most 12 reference files total")
			}
		}
		requestedSeed := settings.Get("seed")
		if requestedSeed == float64(-1) {
			seed, err := rand.Int(rand.Reader, big.NewInt(2147483648))
			if err != nil {
				return nil, err
			}
			settings.Set("seed", seed.Int64())
		}
		start := j.New("width", math.Max(64, math.Ceil(number(settings.Get("width"))/32)*32), "height", math.Max(64, math.Ceil(number(settings.Get("height"))/32)*32)).Merge(object(args.Get("start_frame_options")))
		return h.output("request.json", j.New("args", settings, "model", model, "recipe", recipe, "recipe_sha256", digest(data), "requested_seed", requestedSeed, "start_frame_prompt", fallback(args.Get("start_frame_prompt"), args.Get("prompt")), "start_frame_options", start))
	case "compose":
		v, err := parse(h.Env["REQUEST"])
		if err != nil {
			return nil, err
		}
		request := object(v)
		v, err = parse(envDefault(h.Env, "VIDEO_SOURCE", "null"))
		if err != nil {
			return nil, err
		}
		source := object(v)
		input := object(request.Get("args"))
		if input == nil || !isString(input.Get("prompt")) {
			return nil, errors.New("Video request requires prompt text")
		}
		args := input.Without("start_frame_prompt", "start_frame_options")
		if h.Env["START_FRAME"] != "" {
			args.Set("start_frame", h.Env["START_FRAME"])
		}
		saved := source.Get("styles")
		if saved == nil {
			saved = []any{}
			if source.Get("style") != nil {
				saved = []any{source.Get("style")}
			}
		}
		styles := []any{}
		if request.Get("model") == "wan-remix" && contains([]any{"generate_image", "edit_image"}, source.Get("tool")) {
			for _, v := range array(saved) {
				style := object(v)
				n := number(style.Get("strength"))
				if nonempty(style.Get("id")) && style.Get("id") != "none" && !math.IsNaN(n) && !math.IsInf(n, 0) && n > 0 {
					styles = append(styles, style.Copy().Merge(j.New("asset_id", source.Get("asset_id"))))
				}
			}
		}
		triggers := []any{}
		for _, v := range styles {
			style := object(v)
			ts := style.Get("triggers")
			if ts == nil {
				ts = []any{}
				if nonempty(style.Get("trigger")) {
					ts = []any{style.Get("trigger")}
				}
			}
			for _, v := range flatValues(ts) {
				if nonempty(v) {
					triggers = append(triggers, v)
				}
			}
		}
		prompt := text(args.Get("prompt"))
		for _, v := range unique(triggers) {
			trigger := text(v)
			lines := []string{}
			for _, line := range strings.Split(prompt, "\n") {
				if j.Trim(line) != j.Trim(trigger) {
					lines = append(lines, line)
				}
			}
			prompt = strings.TrimRightFunc(strings.Join(lines, "\n"), func(r rune) bool { return j.Trim(string(r)) == "" }) + "\n\n" + trigger
		}
		if len(j.CodeUnits(prompt)) > 16000 {
			return nil, errors.New("Combined prompt must be at most 16000 characters")
		}
		args.Set("prompt", prompt)
		provenance := j.New("video_recipe", request.Get("recipe"), "video_recipe_sha256", request.Get("recipe_sha256"), "requested_seed", request.Get("requested_seed"))
		if len(styles) > 0 {
			provenance.Set("start_frame_styles", styles)
		}
		args.Set("provenance", provenance)
		return h.output("generation-request.json", args.Copy().Merge(j.New("parameters", args.Copy())))
	}
	return nil, errors.New("Unknown video playbook file operation")
}
