package domains

import (
	"fmt"
	"math"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Shared by native tool callbacks and the still-hosted M5 phone API client.
// These are input decisions only; physical transport remains with that owner.
func displayInput(name string, args *j.Object) (*j.Object, error) {
	if name == "display_attention" {
		message := args.Get("message")
		if message == nil {
			message = ""
		}
		if _, ok := message.(string); !ok {
			return nil, fmt.Errorf("message must be a string")
		}
		for _, field := range []string{"light", "vibrate", "sound", "speak"} {
			if _, ok := args.Get(field).(bool); args.Has(field) && !ok {
				return nil, fmt.Errorf("%s must be a boolean", field)
			}
		}
		if _, ok := args.Get("instructions").(string); args.Has("instructions") && !ok {
			return nil, fmt.Errorf("instructions must be a string")
		}
		command := j.New("message", message, "light", true, "vibrate", false, "sound", true)
		for _, field := range []string{"light", "vibrate", "sound"} {
			if args.Has(field) {
				command.Set(field, args.Get(field))
			}
		}
		return command, nil
	}
	for _, field := range args.Keys() {
		if !slices.Contains([]string{"mode", "expression", "text", "asset_id", "brightness"}, field) {
			return nil, fmt.Errorf("Unknown display property: %s", field)
		}
	}
	mode := args.Get("mode")
	if mode == nil {
		mode = "face"
		if truthy(args.Get("asset_id")) {
			mode = "media"
		}
	}
	if !slices.Contains([]any{"face", "media", "text", "rest", "gallery"}, mode) {
		return nil, fmt.Errorf("mode must be face, media, text, rest or gallery")
	}
	expression := args.Get("expression")
	if expression == nil {
		expression = "calm"
	}
	if !slices.Contains([]any{"calm", "happy", "curious", "thoughtful", "playful", "sleepy"}, expression) {
		return nil, fmt.Errorf("Unknown display expression")
	}
	if _, ok := args.Get("text").(string); args.Has("text") && !ok {
		return nil, fmt.Errorf("text must be a string")
	}
	if args.Has("brightness") {
		number, ok := args.Get("brightness").(float64)
		if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number < 0 || number > 1 {
			return nil, fmt.Errorf("brightness must be between 0 and 1")
		}
	}
	text := args.Get("text")
	if text == nil {
		text = ""
	}
	command := j.New("mode", mode, "expression", expression, "text", text)
	if args.Has("brightness") {
		command.Set("brightness", args.Get("brightness"))
	}
	return command, nil
}

func displaySpeechInput(args, state *j.Object) *j.Object {
	message := stringValue(args.Get("message"))
	if args.Get("speak") != true || j.Trim(message) == "" || state.Get("availability") == "quiet" {
		return nil
	}
	input := j.New("input", message, "mode", "custom", "language", "English")
	if _, ok := args.Get("instructions").(string); ok {
		input.Set("instructions", args.Get("instructions"))
	}
	return input
}

func offlineDisplay(error string) *j.Object {
	return j.New("online", false, "mode", "unknown", "expression", "unknown", "text", "", "availability", "quiet", "brightness", float64(0), "attention", nil, "audio_playing", false, "error", error)
}

func displayToolResult(name string, status *j.Object) *j.Object {
	text := "Phone display updated."
	ok := any(true)
	switch name {
	case "display_status":
		ok = status.Get("online")
		text = "Phone display status."
		if !truthy(ok) {
			text = "Phone display offline: " + j.String(status.Get("error"))
			if !status.Has("error") {
				text = "Phone display offline: undefined"
			}
		}
	case "display_attention":
		switch {
		case status.Get("mode") == "rest":
			text = "Attention saved for later; the phone is quiet and resting. Read display_status for acknowledgement."
		case status.Get("availability") == "quiet":
			text = "Attention shown quietly; speech and cues were suppressed. Read display_status for acknowledgement."
		default:
			text = "Attention shown on the phone. This does not mean it was noticed; read display_status for acknowledgement."
		}
	}
	result := j.New("ok", ok, "text", text, "data", status)
	if name == "display_status" && !status.Has("online") {
		result.Del("ok")
	}
	return j.New("result", result)
}
