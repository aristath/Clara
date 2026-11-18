package lighting

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
)

func target(value any) string {
	if value == nil {
		return "all"
	}
	s := text(value)
	if s != "all" && s != "top" && s != "bottom" {
		fail("target must be all, top or bottom")
	}
	return s
}
func setAnimation(input *j.Object) *j.Object {
	t := target(input.Get("target"))
	if input.Has("color") == input.Has("colors") {
		fail("Supply exactly one of color or colors")
	}
	if input.Has("colors") && t != "all" {
		fail("Use color for a single fan; colors addresses all 24 LEDs")
	}
	var colors Frame
	if input.Has("colors") {
		colors = expandColors(input.Get("colors"))
	} else {
		colors = expandColors([]any{hexColor(input.Get("color"))})
	}
	animation := parseAnimation(j.New("name", "transition", "description", "Direct LED color transition", "repeat", 1, "steps", []any{j.New("colors", frameValue(colors), "fade_ms", duration(input, "transition_ms"), "easing", easing(input, "easing"))}))
	return j.New("action", "play", "kind", "set", "target", t, "animation", animation.value())
}
func compile(q *j.Object, library *Library) (*j.Object, error) {
	input := object(q.Get("value"))
	switch q.Get("mode") {
	case "set":
		return setAnimation(input), nil
	case "named":
		if input.Has("name") == input.Has("steps") {
			fail("Supply exactly one of name or steps")
		}
		var value *j.Object
		if input.Has("name") {
			var err error
			value, err = library.Get(text(input.Get("name")))
			if err != nil {
				return nil, err
			}
		} else {
			value = j.New("name", "custom", "description", "Unsaved LED animation", "steps", input.Get("steps"), "repeat", 1)
		}
		value = value.Copy()
		if input.Has("repeat") {
			value.Set("repeat", input.Get("repeat"))
		}
		return j.New("action", "play", "kind", "play", "target", "all", "animation", parseAnimation(value).value()), nil
	case "control":
		for _, key := range input.Keys() {
			switch key {
			case "animation", "color", "colors", "target", "transition_ms", "easing", "action":
			default:
				fail("Unknown lighting option")
			}
		}
		writes := 0
		for _, key := range []string{"animation", "color", "colors"} {
			if input.Has(key) {
				writes++
			}
		}
		if writes > 1 || (input.Has("action") && writes > 0) {
			fail("Supply one of animation, color, colors, or action")
		}
		if input.Has("animation") {
			if input.Has("transition_ms") || input.Has("easing") {
				fail("transition_ms and easing apply to direct colors; animation timing uses animation.rate")
			}
			a, controls := controlledAnimation(input.Get("animation"))
			return j.New("action", "play", "kind", "animation", "target", target(input.Get("target")), "animation", a.value(), "controls", controls), nil
		}
		if writes > 0 {
			return setAnimation(input), nil
		}
		if input.Has("target") || input.Has("transition_ms") || input.Has("easing") {
			fail("target, transition_ms and easing require a color or animation")
		}
		if !input.Has("action") || input.Get("action") == "status" {
			return j.New("action", "status", "kind", "status"), nil
		}
		if input.Get("action") == "stop" {
			return j.New("action", "stop", "kind", "stop"), nil
		}
		if input.Get("action") == "off" {
			result := setAnimation(j.New("color", "000000"))
			result.Set("kind", "off")
			return result, nil
		}
		fail("action must be status, stop, or off")
	}
	return nil, fmt.Errorf("Unknown lighting compilation")
}
