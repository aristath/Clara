// Package lighting owns Clara's animations, saved library and OpenRGB playback.
package lighting

import (
	_ "embed"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"regexp"
	"strconv"
	"strings"
)

const LEDCount = 24

//go:embed types.json
var typesJSON []byte
var Types = func() []string {
	v, err := j.Decode(typesJSON)
	if err != nil {
		panic(err)
	}
	result := []string{}
	for _, kind := range array(v) {
		result = append(result, text(kind))
	}
	return result
}()

type Frame []string
type Step struct {
	Colors     Frame
	Fade, Hold float64
	Easing     string
}
type Animation struct {
	Name, Description string
	Steps             []Step
	Repeat            float64
}
type inputError string

func (e inputError) Error() string    { return string(e) }
func fail(format string, args ...any) { panic(inputError(fmt.Sprintf(format, args...))) }
func object(v any) *j.Object          { o, _ := v.(*j.Object); return o }
func array(v any) []any               { a, _ := v.([]any); return a }
func text(v any) string               { s, _ := v.(string); return s }
func number(v any) float64            { n, _ := v.(float64); return n }
func finite(n float64) bool           { return !math.IsNaN(n) && !math.IsInf(n, 0) }
func frameValue(frame Frame) []any {
	result := make([]any, len(frame))
	for i, v := range frame {
		result[i] = v
	}
	return result
}
func frameFrom(value any) Frame {
	result := Frame{}
	for _, v := range array(value) {
		result = append(result, text(v))
	}
	return result
}

var colorPattern = regexp.MustCompile(`^#?[0-9a-fA-F]{6}$`)
var namePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

func hexColor(value any) string {
	s, ok := value.(string)
	if !ok || !colorPattern.MatchString(s) {
		fail("Colors must be six-digit RGB hex values")
	}
	return strings.ToLower(strings.TrimPrefix(s, "#"))
}
func expandColors(value any) Frame {
	values, ok := value.([]any)
	if !ok || (len(values) != 1 && len(values) != 2 && len(values) != LEDCount) {
		fail("colors must contain 1, 2, or 24 RGB hex values")
	}
	colors := Frame{}
	for _, v := range values {
		colors = append(colors, hexColor(v))
	}
	if len(colors) == LEDCount {
		return colors
	}
	result := make(Frame, LEDCount)
	for i := range result {
		index := 0
		if len(colors) == 2 && i >= 12 {
			index = 1
		}
		result[i] = colors[index]
	}
	return result
}
func duration(o *j.Object, key string) float64 {
	if !o.Has(key) {
		return 0
	}
	value, ok := o.Get(key).(float64)
	if !ok || !finite(value) || value < 0 {
		fail("Durations must be finite nonnegative milliseconds")
	}
	return value
}
func easing(o *j.Object, key string) string {
	if !o.Has(key) {
		return "smooth"
	}
	value := text(o.Get(key))
	switch value {
	case "linear", "smooth", "ease-in", "ease-out":
		return value
	}
	fail("Unknown LED easing")
	return ""
}
func parseAnimation(value any) Animation {
	in := object(value)
	if value == nil {
		fail("Animation must be an object")
	}
	if in == nil {
		if _, ok := value.([]any); !ok {
			fail("Animation must be an object")
		}
	}
	name := text(in.Get("name"))
	if !namePattern.MatchString(name) {
		fail("Animation name must use lowercase letters, digits and hyphens (1–64 characters)")
	}
	description, ok := in.Get("description").(string)
	if !ok || j.Trim(description) == "" {
		fail("Animation description is required")
	}
	steps, ok := in.Get("steps").([]any)
	if !ok || len(steps) == 0 || len(steps) > 4096 {
		fail("Animation requires 1–4096 steps")
	}
	repeat := float64(1)
	if in.Get("repeat") != nil {
		value, ok := in.Get("repeat").(float64)
		if !ok || !j.SafeInteger(value) || value < 0 {
			fail("repeat must be a nonnegative integer; 0 loops until stopped")
		}
		repeat = value
	}
	result := Animation{Name: name, Description: j.Trim(description), Repeat: repeat}
	zero := true
	for _, v := range steps {
		step := object(v)
		if step == nil {
			fail("Each animation step must be an object")
		}
		parsed := Step{Colors: expandColors(step.Get("colors")), Fade: duration(step, "fade_ms"), Hold: duration(step, "hold_ms"), Easing: easing(step, "easing")}
		if parsed.Fade+parsed.Hold != 0 {
			zero = false
		}
		result.Steps = append(result.Steps, parsed)
	}
	if zero && repeat != 1 {
		fail("Repeated animations need a positive cycle duration")
	}
	return result
}
func (a Animation) value() *j.Object {
	steps := []any{}
	for _, s := range a.Steps {
		steps = append(steps, j.New("colors", frameValue(s.Colors), "fade_ms", s.Fade, "hold_ms", s.Hold, "easing", s.Easing))
	}
	return j.New("name", a.Name, "description", a.Description, "steps", steps, "repeat", a.Repeat)
}
func (a Animation) cycleMS() float64 {
	sum := 0.0
	for _, s := range a.Steps {
		sum += s.Fade + s.Hold
	}
	return sum
}
func interpolate(from, to Frame, fraction float64, curve string) Frame {
	t := math.Max(0, math.Min(1, fraction))
	switch curve {
	case "smooth":
		t = t * t * (3 - 2*t)
	case "ease-in":
		t *= t
	case "ease-out":
		t = 1 - (1-t)*(1-t)
	}
	result := make(Frame, len(to))
	for i, target := range to {
		color := ""
		for _, offset := range []int{0, 2, 4} {
			a, _ := strconv.ParseUint(from[i][offset:offset+2], 16, 8)
			b, _ := strconv.ParseUint(target[offset:offset+2], 16, 8)
			left := float64(a) * (1 - t)
			right := float64(b) * t
			color += fmt.Sprintf("%02x", int(math.Floor(left+right+0.5)))
		}
		result[i] = color
	}
	return result
}

type sample struct {
	Colors Frame
	Cycle  float64
	Done   bool
}

func (s sample) value() *j.Object {
	return j.New("colors", frameValue(s.Colors), "cycle", s.Cycle, "done", s.Done)
}
func animationFrame(a Animation, initial Frame, elapsed float64) sample {
	cycleMS := a.cycleMS()
	last := a.Steps[len(a.Steps)-1].Colors
	if cycleMS == 0 || (a.Repeat > 0 && elapsed >= cycleMS*a.Repeat) {
		cycle := a.Repeat
		if cycle == 0 {
			cycle = 1
		}
		return sample{last, cycle, true}
	}
	cycle := math.Floor(elapsed / cycleMS)
	remaining := elapsed - cycle*cycleMS
	previous := initial
	if cycle != 0 {
		previous = last
	}
	for _, step := range a.Steps {
		if remaining < step.Fade {
			return sample{interpolate(previous, step.Colors, remaining/step.Fade, step.Easing), cycle + 1, false}
		}
		remaining -= step.Fade
		if remaining < step.Hold {
			return sample{step.Colors, cycle + 1, false}
		}
		remaining -= step.Hold
		previous = step.Colors
	}
	return sample{last, cycle + 1, false}
}

//go:embed builtins.json
var builtinJSON []byte

func builtins() []Animation {
	value, err := j.Decode(builtinJSON)
	if err != nil {
		panic(err)
	}
	result := []Animation{}
	for _, v := range array(value) {
		result = append(result, parseAnimation(v))
	}
	return result
}
func controlledAnimation(value any) (Animation, *j.Object) {
	in := object(value)
	if in == nil {
		fail("animation must be an object")
	}
	for _, key := range in.Keys() {
		if key != "type" && key != "colors" && key != "rate" && key != "repeat" {
			fail("Unknown animation option")
		}
	}
	typeName := text(in.Get("type"))
	found := false
	for _, v := range Types {
		found = found || typeName == v
	}
	if !found {
		fail("animation.type must be %s", strings.Join(Types, ", "))
	}
	var animation Animation
	for _, v := range builtins() {
		if v.Name == typeName {
			animation = v
			break
		}
	}
	originalMS := animation.cycleMS()
	rate := 60000 / originalMS
	if in.Get("rate") != nil {
		var ok bool
		rate, ok = in.Get("rate").(float64)
		if !ok {
			fail("animation.rate must be a positive finite rate per minute; heartbeat uses beats per minute")
		}
	}
	if !finite(rate) || rate <= 0 || !finite(60000/rate) {
		fail("animation.rate must be a positive finite rate per minute; heartbeat uses beats per minute")
	}
	colors := Frame{}
	if !in.Has("colors") {
		if typeName == "heartbeat" || typeName == "breathe" {
			colors = Frame{animation.Steps[1].Colors[0], animation.Steps[0].Colors[0]}
		} else {
			seen := map[string]bool{}
			for _, s := range animation.Steps {
				for _, c := range s.Colors {
					if !seen[c] {
						colors = append(colors, c)
						seen[c] = true
					}
				}
			}
		}
	} else {
		values, ok := in.Get("colors").([]any)
		if !ok || len(values) == 0 || len(values) > 24 {
			fail("animation.colors must contain 1–24 RGB hex colors")
		}
		for _, v := range values {
			colors = append(colors, hexColor(v))
		}
		expand := func(colors ...string) Frame { return expandColors(frameValue(colors)) }
		if typeName == "heartbeat" || typeName == "breathe" {
			if len(colors) == 1 {
				colors = Frame{"000000", colors[0]}
			}
			if len(colors) != 2 {
				fail("%s colors must be [background, pulse], or a single pulse color", typeName)
			}
			background, pulse := colors[0], colors[1]
			animation.Steps[0].Colors = expand(pulse)
			animation.Steps[1].Colors = expand(background)
			if typeName == "heartbeat" {
				animation.Steps[2].Colors = interpolate(expand(background), expand(pulse), 0.65, "linear")
				animation.Steps[3].Colors = expand(background)
			}
		} else {
			animation.Steps = nil
			if typeName == "rainbow" {
				for phase := 0; phase < 24; phase++ {
					frame := Frame{}
					for led := 0; led < 24; led++ {
						position := float64((led+phase)%24) * float64(len(colors)) / 24
						index := int(math.Floor(position)) % len(colors)
						frame = append(frame, interpolate(expand(colors[index]), expand(colors[(index+1)%len(colors)]), position-math.Floor(position), "linear")[0])
					}
					animation.Steps = append(animation.Steps, Step{frame, originalMS / 24, 0, "linear"})
				}
			} else {
				for i, color := range colors {
					frame := expand(color)
					if typeName == "aurora" {
						frame = expand(color, colors[(i+1)%len(colors)])
					}
					animation.Steps = append(animation.Steps, Step{frame, originalMS / float64(len(colors)), 0, "smooth"})
				}
			}
		}
	}
	scale := 60000 / rate / originalMS
	for i := range animation.Steps {
		animation.Steps[i].Fade *= scale
		animation.Steps[i].Hold *= scale
	}
	v := animation.value()
	if in.Has("repeat") {
		v.Set("repeat", in.Get("repeat"))
	}
	animation = parseAnimation(v)
	return animation, j.New("type", typeName, "colors", frameValue(colors), "rate", rate)
}
