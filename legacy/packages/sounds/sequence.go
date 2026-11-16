// Package sounds owns Clara's catalog, sound sequences and preparation of audio.
package sounds

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"regexp"
	"strconv"
	"strings"
)

type domainError struct {
	message string
	status  int
}

func (e domainError) Error() string { return e.message }
func fail(status int, format string, args ...any) {
	panic(domainError{fmt.Sprintf(format, args...), status})
}
func obj(v any) *j.Object { o, _ := v.(*j.Object); return o }
func str(v any) string    { s, _ := v.(string); return s }
func arr(v any) []any     { a, _ := v.([]any); return a }
func num(v any) float64   { n, _ := v.(float64); return n }
func trim(v any) string   { return j.Trim(str(v)) }
func truth(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	default:
		return true
	}
}

var namePattern = regexp.MustCompile(`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`)
var choicePattern = regexp.MustCompile(`^oneOf\(([^()]*)\)$`)
var pausePattern = regexp.MustCompile(`^pause-([0-9]+(?:\.[0-9]+)?)(ms|s)$`)
var durationPattern = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?)(ms|s)$`)

func name(value string) string {
	if !namePattern.MatchString(value) || strings.HasPrefix(value, "pause-") {
		fail(400, "Sound names must use lowercase letters, numbers and hyphens, and cannot start with pause-.")
	}
	return value
}
func safeInteger(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && math.Trunc(value) == value && math.Abs(value) <= 9007199254740991
}
func duration(q *j.Object) float64 {
	if !q.Has("value") {
		return 30000
	}
	m := durationPattern.FindStringSubmatch(trim(q.Get("value")))
	value := math.NaN()
	if m != nil {
		value, _ = strconv.ParseFloat(m[1], 64)
		if m[2] == "s" {
			value *= 1000
		}
	}
	if !safeInteger(value) || value <= 0 || value > 2147483647 {
		fail(400, "Duration must be positive seconds or milliseconds, such as 20s or 1500ms.")
	}
	return value
}
func parse(sequence string) []any {
	if j.Trim(sequence) == "" {
		fail(400, "Enter at least one sound.")
	}
	tokens := strings.FieldsFunc(sequence, func(r rune) bool { return j.Trim(string(r)) == "" })
	steps := []any{}
	hasSound := false
	for _, token := range tokens {
		if m := choicePattern.FindStringSubmatch(token); m != nil {
			names := []any{}
			seen := map[string]bool{}
			for _, value := range strings.Split(m[1], ",") {
				name(value)
				names = append(names, value)
				seen[value] = true
			}
			if len(seen) < 2 || len(seen) != len(names) {
				fail(400, "oneOf needs at least two different sound or preset names.")
			}
			steps = append(steps, j.New("type", "oneOf", "names", names))
			hasSound = true
		} else if m := pausePattern.FindStringSubmatch(token); m != nil {
			value, _ := strconv.ParseFloat(m[1], 64)
			if m[2] == "s" {
				value *= 1000
			}
			if !safeInteger(value) || value < 0 {
				fail(400, "Invalid pause: %s. Use whole milliseconds or seconds, such as pause-500ms.", token)
			}
			steps = append(steps, j.New("type", "pause", "milliseconds", value))
		} else {
			if strings.HasPrefix(token, "pause-") {
				fail(400, "Invalid pause: %s. Use pause-1s or pause-500ms.", token)
			}
			steps = append(steps, j.New("type", "sound", "name", name(token)))
			hasSound = true
		}
	}
	if !hasSound {
		fail(400, "A sequence must contain a sound.")
	}
	return steps
}

type chooser func(int, string) int

type resolver struct {
	sounds          map[string][]any
	presets         map[string]*j.Object
	parsed          map[string][]any
	sequences       map[string][]any
	validated       map[string]bool
	includeDisabled bool
}

func newResolver(catalog *j.Object, includeDisabled bool) *resolver {
	r := &resolver{sounds: map[string][]any{}, presets: map[string]*j.Object{}, parsed: map[string][]any{}, sequences: map[string][]any{}, validated: map[string]bool{}, includeDisabled: includeDisabled}
	for _, value := range arr(catalog.Get("recordings")) {
		record := obj(value)
		key := str(record.Get("name"))
		r.sounds[key] = append(r.sounds[key], record)
	}
	for _, value := range arr(catalog.Get("presets")) {
		record := obj(value)
		r.presets[str(record.Get("name"))] = record
	}
	return r
}
func (r *resolver) parse(sequence string) []any {
	if steps, ok := r.sequences[sequence]; ok {
		return steps
	}
	steps := parse(sequence)
	r.sequences[sequence] = steps
	return steps
}
func (r *resolver) validateName(key string, parents []string) {
	preset := r.presets[key]
	if preset != nil && len(r.sounds[key]) > 0 {
		fail(400, "Name is used by both a recording and a preset: %s", key)
	}
	available := truth(preset.Get("enabled"))
	for _, value := range r.sounds[key] {
		available = available || truth(obj(value).Get("enabled"))
	}
	if !r.includeDisabled && len(parents) == 0 && !available {
		fail(400, "Unknown or unavailable sound: %s", key)
	}
	if preset != nil {
		for _, parent := range parents {
			if parent == key {
				fail(400, "Circular preset: %s", strings.Join(append(parents, key), " → "))
			}
		}
		if r.validated[key] {
			return
		}
		steps := r.parse(str(preset.Get("sequence")))
		r.parsed[key] = steps
		r.validateSteps(steps, append(parents, key))
		r.validated[key] = true
	} else if len(r.sounds[key]) == 0 {
		fail(400, "Unknown or unavailable sound: %s", key)
	}
}
func (r *resolver) validateSteps(steps []any, parents []string) {
	for _, value := range steps {
		step := obj(value)
		switch step.Get("type") {
		case "sound":
			r.validateName(str(step.Get("name")), parents)
		case "oneOf":
			for _, key := range arr(step.Get("names")) {
				r.validateName(str(key), parents)
			}
		}
	}
}
func (r *resolver) validate(sequence string) []any {
	steps := r.parse(sequence)
	r.validateSteps(steps, nil)
	return steps
}

// walk expands selected branches lazily so rendering can enforce its sample and
// memory budgets before materializing an exponential sequence.
func (r *resolver) walk(steps []any, nested bool, choose chooser, previous map[string]string, emit func(*j.Object)) {
	selectIndex := func(count int, key string) int {
		index := choose(count, key)
		if index < 0 || index >= count {
			fail(400, "Invalid sound selection")
		}
		return index
	}
	for _, value := range steps {
		step := obj(value)
		if step.Get("type") == "pause" {
			emit(step)
			continue
		}
		key := str(step.Get("name"))
		if step.Get("type") == "oneOf" {
			names := arr(step.Get("names"))
			labels := []string{}
			for _, v := range names {
				labels = append(labels, str(v))
			}
			key = str(names[selectIndex(len(names), "oneOf("+strings.Join(labels, ",")+")")])
		}
		if p, ok := r.parsed[key]; ok {
			r.walk(p, true, choose, previous, emit)
			continue
		}
		variants := []any{}
		for _, value := range r.sounds[key] {
			if nested || r.includeDisabled || truth(obj(value).Get("enabled")) {
				variants = append(variants, value)
			}
		}
		index := selectIndex(len(variants), key)
		if len(variants) > 1 && previous[key] == str(obj(variants[index]).Get("id")) {
			index = (index + 1) % len(variants)
		}
		previous[key] = str(obj(variants[index]).Get("id"))
		emit(j.New("type", "sound", "name", key, "recording", variants[index]))
	}
}
func resolve(sequence string, catalog *j.Object, includeDisabled bool, choose chooser) []any {
	r := newResolver(catalog, includeDisabled)
	steps := r.validate(sequence)
	result := []any{}
	r.walk(steps, false, choose, map[string]string{}, func(step *j.Object) { result = append(result, step) })
	return result
}
func requestChoice(q *j.Object) chooser {
	if !q.Has("choices") {
		return func(int, string) int { return 0 }
	}
	choices := arr(q.Get("choices"))
	index := 0
	return func(_ int, _ string) int {
		if index >= len(choices) {
			fail(400, "Invalid sound selection")
		}
		value, ok := choices[index].(float64)
		index++
		if !ok || !safeInteger(value) {
			fail(400, "Invalid sound selection")
		}
		return int(value)
	}
}
