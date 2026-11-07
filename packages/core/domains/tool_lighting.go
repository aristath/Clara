package domains

import (
	"context"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The existing lighting owner retains compilation, saved programs and hardware
// playback. Only plain method arguments cross its temporary M5.6 host boundary.
func (h *Handler) beginLightingTool(ctx context.Context, q *j.Object) *j.Object {
	name := stringValue(q.Get("op"))
	args := objectValue(q.Get("args"))
	method, parameters := "", []any{}
	switch name {
	case "control_lighting":
		method, parameters = "control", []any{args}
	case "led_status":
		method = "status"
	case "led_set":
		method, parameters = "set", []any{args}
	case "led_animation_save":
		method, parameters = "save", []any{args}
	case "led_animations":
		method = "list"
		if args.Has("name") {
			value, err := h.toolString(args, "name", true)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			method, parameters = "get", []any{value}
		}
	case "led_animation_play":
		value := j.New()
		if args.Has("name") {
			name, err := h.toolString(args, "name", true)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			value.Set("name", name)
		}
		if args.Has("steps") {
			value.Set("steps", args.Get("steps"))
		}
		if args.Has("repeat") {
			repeat, err := h.toolNumber(args, "repeat")
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			if repeat != nil {
				value.Set("repeat", repeat)
			}
		}
		method, parameters = "playNamed", []any{value}
	case "led_stop":
		off, err := h.toolBoolean(args.Get("off"), "off")
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		method = "stop"
		if off == true {
			method, parameters = "set", []any{j.New("color", "000000")}
		}
	}
	q.Set("effect", j.New("kind", "lighting", "method", method, "args", parameters))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) finishLightingTool(q, outcome *j.Object) *j.Object {
	name := stringValue(objectValue(q.Get("toolInvocation")).Get("name"))
	value := outcome.Get("result")
	state := objectValue(value)
	text, ok := "", any(true)
	data := value
	switch name {
	case "control_lighting":
		data = state.Get("state")
		kind := state.Get("kind")
		controls := objectValue(state.Get("controls"))
		switch {
		case kind == "animation" && controls != nil:
			unit := "cycles"
			if controls.Get("type") == "heartbeat" {
				unit = "heartbeats"
			} else if controls.Get("type") == "breathe" {
				unit = "breaths"
			}
			text = fmt.Sprintf("%s started at %s %s per minute.", j.String(controls.Get("type")), j.String(controls.Get("rate")), unit)
		case kind == "set":
			text = "Lighting colors accepted."
		case kind == "status":
			ok = objectValue(data).Get("connected") == true
			text = string(j.Encode(data))
		case kind == "off":
			text = "Case lighting is off."
		default:
			text = "Lighting playback stopped; holding the last frame."
		}
	case "led_status":
		ok = state.Get("connected")
		text = string(j.Encode(value))
	case "led_set":
		text = "LED colors accepted; any transition runs independently. Use led_status for playback state."
	case "led_animation_save":
		text = "Saved LED animation " + j.String(state.Get("name")) + "; playback has not changed."
		data = j.New("animation", value)
	case "led_animation_play":
		text = "LED animation started and runs independently until completed, stopped, replaced, or Clara restarts."
	case "led_stop":
		text = "LED playback stopped; the last colors remain displayed."
		if objectValue(q.Get("effect")).Get("method") == "set" {
			text = "LED playback stopped and LEDs turned off."
		}
	case "led_animations":
		animations := []any{value}
		data = j.New("animations", animations)
		if !objectValue(q.Get("args")).Has("name") {
			animations = []any{}
			for _, item := range values(state.Get("animations")) {
				animation := objectValue(item)
				steps := values(animation.Get("steps"))
				cycle := float64(0)
				for _, step := range steps {
					part := objectValue(step)
					cycle += part.Get("fade_ms").(float64)
					cycle += part.Get("hold_ms").(float64)
				}
				animations = append(animations, animation.Without("steps").Merge(j.New("step_count", len(steps), "cycle_ms", cycle)))
			}
			data = j.New("animations", animations)
			if len(values(state.Get("diagnostics"))) > 0 {
				objectValue(data).Set("diagnostics", state.Get("diagnostics"))
			}
		}
		text = string(j.Encode(animations))
	}
	result := j.New("ok", ok, "text", text)
	if outcome.Has("result") || data != nil {
		result.Set("data", data)
	}
	return j.New("result", result)
}
