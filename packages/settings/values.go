// Package settings owns Clara's device configuration and profile preferences.
package settings

import (
	_ "embed"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"math"
	"math/big"
	"strconv"
	"strings"
)

//go:embed defaults.json
var defaultJSON []byte

//go:embed fields.json
var fieldsJSON []byte

func decode(data []byte) any {
	v, err := j.Decode(data)
	if err != nil {
		panic(err)
	}
	return v
}

var defaults = object(decode(defaultJSON))
var fields = object(decode(fieldsJSON))

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func text(v any) string      { s, _ := v.(string); return s }
func number(v any) float64   { n, _ := v.(float64); return n }
func finite(v any) bool      { n, ok := v.(float64); return ok && !math.IsInf(n, 0) && !math.IsNaN(n) }
func integer(v any) bool {
	return finite(v) && math.Trunc(number(v)) == number(v) && math.Abs(number(v)) <= 9007199254740991
}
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
func array(v any) []any { a, _ := v.([]any); return a }
func stringsOnly(v any) bool {
	a, ok := v.([]any)
	if !ok {
		return false
	}
	for _, v := range a {
		if _, ok := v.(string); !ok {
			return false
		}
	}
	return true
}
func cloneObject(o *j.Object) *j.Object {
	if o == nil {
		return j.New()
	}
	return object(j.Clone(o))
}
func has(a []any, v any) bool {
	for _, x := range a {
		if x == v {
			return true
		}
	}
	return false
}
func unique(a []any) []any {
	r := []any{}
	for _, v := range a {
		if !has(r, v) {
			r = append(r, v)
		}
	}
	return r
}
func jsNumber(v any) float64 {
	switch x := v.(type) {
	case nil:
		return 0
	case float64:
		return x
	case bool:
		if x {
			return 1
		}
		return 0
	case []any:
		if len(x) == 0 {
			return 0
		}
		if len(x) == 1 {
			if x[0] == nil {
				return 0
			}
			if _, ok := x[0].([]any); ok {
				return jsNumber(x[0])
			}
			return jsNumber(j.String(x[0]))
		}
		return math.NaN()
	case string:
		s := j.Trim(x)
		if s == "" {
			return 0
		}
		for _, prefix := range []string{"0x", "0X", "0b", "0B", "0o", "0O"} {
			if strings.HasPrefix(s, prefix) {
				base := 16
				if prefix[1] == 'b' || prefix[1] == 'B' {
					base = 2
				}
				if prefix[1] == 'o' || prefix[1] == 'O' {
					base = 8
				}
				digits := s[2:]
				if digits == "" || digits[0] == '+' || digits[0] == '-' {
					return math.NaN()
				}
				n, ok := new(big.Int).SetString(digits, base)
				if !ok {
					return math.NaN()
				}
				f, _ := new(big.Float).SetInt(n).Float64()
				return f
			}
		}
		if s != "Infinity" && s != "+Infinity" && s != "-Infinity" && !matches(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`, s) {
			return math.NaN()
		}
		n, e := strconv.ParseFloat(s, 64)
		if e != nil && !math.IsInf(n, 0) {
			return math.NaN()
		}
		return n
	default:
		return math.NaN()
	}
}

const DefaultActivityHeartbeatMS = 1500

func ActivityHeartbeatMS(v any) float64 {
	n := jsNumber(v)
	if math.IsInf(n, 0) || math.IsNaN(n) {
		return DefaultActivityHeartbeatMS
	}
	return math.Max(100, math.Floor(n))
}
func merge(base, override *j.Object) *j.Object {
	result := cloneObject(base)
	for _, key := range override.Keys() {
		v := override.Get(key)
		old := result.Get(key)
		if key == "mcpServers" {
			a, aok := old.([]any)
			b, bok := v.([]any)
			if aok && bok {
				list := append([]any{}, a...)
				for _, v := range b {
					item := object(v)
					if item == nil {
						continue
					}
					name, ok := item.Get("name").(string)
					if !ok {
						continue
					}
					index := -1
					for i, x := range list {
						p := object(x)
						if p != nil && p.Get("name") == name {
							index = i
							break
						}
					}
					if index < 0 {
						list = append(list, j.Clone(item))
					} else {
						list[index] = object(list[index]).Copy().Merge(item)
					}
				}
				result.Set(key, list)
				continue
			}
		}
		if object(old) != nil && object(v) != nil {
			result.Set(key, merge(object(old), object(v)))
		} else {
			result.Set(key, j.Clone(v))
		}
	}
	return result
}

// NormalizeToolPermissions shares the canonical profile defaults with native callers.
func NormalizeToolPermissions(v any) *j.Object {
	return object(normalizedPermissions(v))
}

func normalizedPermissions(v any) any {
	result := cloneObject(object(defaults.Get("toolPermissions")))
	profiles := object(result.Get("profiles"))
	raw := object(object(v).Get("profiles"))
	for _, id := range profiles.Keys() {
		fallback := object(profiles.Get(id))
		input := object(raw.Get(id))
		value := input.Get("default")
		if value == "allow" || value == "deny" {
			fallback.Set("default", value)
		}
		m := cloneObject(object(fallback.Get("tools")))
		given := object(input.Get("tools"))
		for _, name := range given.Keys() {
			n := j.Trim(name)
			val := given.Get(name)
			if n != "" && (val == "allow" || val == "deny") {
				m.Set(n, val)
			}
		}
		fallback.Set("tools", m)

	}
	if given := object(object(v).Get("exposure")); given != nil {
		exposure := j.New()
		for _, name := range given.Keys() {
			value := given.Get(name)
			if n := j.Trim(name); n != "" && (value == "exposed" || value == "discoverable") {
				exposure.Set(n, value)
			}
		}
		result.Set("exposure", exposure)
	}
	return result
}

// NormalizeToolIntentGuard shares configured guard defaults with native chat loops.
func NormalizeToolIntentGuard(v any) *j.Object {
	d := cloneObject(object(defaults.Get("toolIntentGuard")))
	raw := object(v)
	if b, ok := raw.Get("enabled").(bool); ok {
		d.Set("enabled", b)
	}
	for _, key := range []string{"preTurnPhrases", "postTurnPhrases"} {
		if !stringsOnly(raw.Get(key)) {
			continue
		}
		seen := map[string]bool{}
		list := []any{}
		for _, v := range array(raw.Get(key)) {
			s := collapse(text(v))
			lower := cases.Lower(language.Und).String(s)
			if s != "" && !seen[lower] {
				seen[lower] = true
				list = append(list, s)
			}
		}
		d.Set(key, list)
	}

	return d
}
func collapse(s string) string {
	return strings.Join(strings.FieldsFunc(s, func(r rune) bool { return j.Trim(string(r)) == "" }), " ")
}
func normalizedAutonomy(v any) any {
	d := cloneObject(object(defaults.Get("autonomy")))
	raw := object(v)
	for _, kind := range []string{"generic", "user"} {
		moment := object(d.Get(kind))
		r := object(raw.Get(kind))
		if b, ok := r.Get("enabled").(bool); ok {
			moment.Set("enabled", b)
		}
		for _, key := range []string{"intervalMs", "minIdleMs"} {
			if finite(r.Get(key)) {
				min := float64(0)
				if key == "intervalMs" {
					min = 1000
				}
				moment.Set(key, math.Max(min, math.Floor(number(r.Get(key)))))
			}
		}
	}
	return d
}
func compaction(v any) any {
	d := cloneObject(object(defaults.Get("chatCompaction")))
	r := object(v)
	if integer(r.Get("recentMessages")) && number(r.Get("recentMessages")) >= 0 {
		d.Set("recentMessages", r.Get("recentMessages"))
	}
	for _, key := range []string{"model", "prompt"} {
		if s, ok := r.Get(key).(string); ok && j.Trim(s) != "" {
			d.Set(key, j.Trim(s))
		}
	}
	return d
}

func ResolveChatCompaction(value any) *j.Object { return object(compaction(value)) }

func PresenceContextLimit(value any) any {
	if value != nil {
		return value
	}
	return defaults.Get("presenceContextMessages")
}

// ReasoningOptions resolves configured labels without inventing a fixed effort scale.
func ReasoningOptions(in *j.Object) ([]any, string) {
	levels, ok := in.Get("reasoningLevels").([]any)
	if !ok {
		levels = array(defaults.Get("reasoningLevels"))
	}
	wanted := text(defaults.Get("defaultReasoningEffort"))
	if s, ok := in.Get("defaultReasoningEffort").(string); ok && j.Trim(s) != "" {
		wanted = j.Trim(s)
	}
	if has(levels, wanted) {
		return levels, wanted
	}
	if len(levels) > 0 {
		return levels, text(levels[0])
	}
	return levels, ""
}

// The settings form sends editable numbers, not a second implementation of
// device policy. Normalize its supported numeric representations before the
// existing parser resolves canonical defaults and permission/phrase rules.
func normalizeEditorDevice(input *j.Object) *j.Object {
	if input == nil {
		fail("Device settings must contain a JSON object")
	}
	raw := cloneObject(input)
	for _, field := range []string{"contextSize", "activityHeartbeatMs"} {
		if raw.Has(field) {
			minimum := float64(0)
			if field == "activityHeartbeatMs" {
				minimum = 100
			}
			raw.Set(field, math.Max(minimum, math.Floor(jsNumber(raw.Get(field)))))
		}
	}
	if raw.Has("recentHistoryPercent") {
		raw.Set("recentHistoryPercent", math.Min(100, math.Max(0, jsNumber(raw.Get("recentHistoryPercent")))))
	}
	if autonomy := object(raw.Get("autonomy")); autonomy != nil {
		for _, kind := range []string{"generic", "user"} {
			if value := object(autonomy.Get(kind)); value != nil {
				for _, field := range []string{"intervalMs", "minIdleMs"} {
					if value.Has(field) {
						value.Set(field, jsNumber(value.Get(field)))
					}
				}
			}
		}
	}
	result := deviceFrom(parseDevice(j.Encode(raw)))
	// Keep invalid editable values visible to the save validator. Dropping one
	// here would silently discard the user's draft and falsely report success.
	for _, key := range raw.Keys() {
		if fields.Has(key) && !result.Has(key) {
			result.Set(key, raw.Get(key))
		}
	}
	return result
}

func deviceFrom(raw *j.Object) *j.Object {
	in := merge(defaults, raw)
	out := j.New()
	for _, key := range []string{"contextSize", "presenceContextMessages"} {
		if integer(in.Get(key)) && number(in.Get(key)) >= 0 {
			out.Set(key, in.Get(key))
		}
	}
	if n := in.Get("recentHistoryPercent"); finite(n) && number(n) >= 0 && number(n) <= 100 {
		out.Set("recentHistoryPercent", n)
	}
	if s := j.Trim(text(in.Get("innerVoiceModel"))); s != "" {
		out.Set("innerVoiceModel", s)
	}
	if object(in.Get("memoryContext")) != nil {
		context := j.New()
		if value, ok := object(in.Get("memoryContext")).Get("enabled").(bool); ok {
			context.Set("enabled", value)
		}
		out.Set("memoryContext", context)
	}
	if object(in.Get("chatCompaction")) != nil {
		out.Set("chatCompaction", compaction(in.Get("chatCompaction")))
	}
	if object(in.Get("wakeWord")) != nil {
		out.Set("wakeWord", in.Get("wakeWord"))
	}
	for _, key := range []string{"audioInputDevices", "audioOutputDevices", "mcpServers"} {
		if _, ok := in.Get(key).([]any); ok {
			out.Set(key, in.Get(key))
		}
	}
	for _, key := range []string{"audioAutoPlay", "subconsciousEnabled"} {
		if _, ok := in.Get(key).(bool); ok {
			out.Set(key, in.Get(key))
		}
	}
	for _, key := range []string{"speechVolume", "breathingVolume"} {
		if _, ok := in.Get(key).(float64); ok {
			out.Set(key, in.Get(key))
		}
	}
	for _, key := range []string{"llmBaseUrl", "llmApiKey", "defaultModel"} {
		if _, ok := in.Get(key).(string); ok {
			out.Set(key, in.Get(key))
		}
	}
	levels := []any{}
	if a, ok := in.Get("reasoningLevels").([]any); ok {
		for _, v := range a {
			if s, ok := v.(string); ok && j.Trim(s) != "" {
				levels = append(levels, j.Trim(s))
			}
		}
		out.Set("reasoningLevels", levels)
	} else {
		levels = append(levels, array(defaults.Get("reasoningLevels"))...)
	}
	_, effort := ReasoningOptions(in.Copy().Merge(j.New("reasoningLevels", levels)))
	out.Set("reasoningLevels", unique(levels))
	out.Set("defaultReasoningEffort", effort)
	for _, key := range []string{"urlSummarizerBaseUrl", "browserSearchBaseUrl", "songyaBaseUrl"} {
		if s, ok := in.Get(key).(string); ok {
			s = j.Trim(s)
			if s == "" {
				s = text(defaults.Get(key))
			}
			out.Set(key, s)
		}
	}
	if in.Has("activityHeartbeatMs") {
		out.Set("activityHeartbeatMs", ActivityHeartbeatMS(in.Get("activityHeartbeatMs")))
	}
	if in.Has("toolPermissions") {
		out.Set("toolPermissions", normalizedPermissions(in.Get("toolPermissions")))
	}
	if in.Has("toolIntentGuard") {
		out.Set("toolIntentGuard", NormalizeToolIntentGuard(in.Get("toolIntentGuard")))
	}
	if object(in.Get("autonomy")) != nil {
		out.Set("autonomy", normalizedAutonomy(in.Get("autonomy")))
	}
	if p := object(in.Get("soulUpdate")); p != nil {
		out.Set("soulUpdate", j.New("enabled", p.Get("enabled") != false))
	}
	return out
}
func userFrom(raw any, workspace string) *j.Object {
	if raw == nil {
		fail("Cannot convert undefined or null to object")
	}
	r := object(raw)
	path := j.Trim(text(r.Get("workspace")))
	if path == "" {
		path = workspace
	}
	out := j.New("workspace", path)
	if _, ok := r.Get("defaultBreathingPreset").(string); ok {
		out.Set("defaultBreathingPreset", r.Get("defaultBreathingPreset"))
	}
	return out
}

type inputError string

func (e inputError) Error() string    { return string(e) }
func fail(format string, args ...any) { panic(inputError(fmt.Sprintf(format, args...))) }
func checked(f func() any) (result any, err error) {
	defer func() {
		if v := recover(); v != nil {
			if e, ok := v.(inputError); ok {
				err = e
			} else {
				panic(v)
			}
		}
	}()
	result = f()
	return
}

// URLSummarizerBaseURL resolves the client's existing blank-value fallback from
// the same defaults as persisted settings.
func URLSummarizerBaseURL(value any) string {
	if text, ok := value.(string); ok && j.Trim(text) != "" {
		return j.Trim(text)
	}
	return defaults.Get("urlSummarizerBaseUrl").(string)
}

// ToolExposureFor resolves model visibility separately from access permissions.
func ToolExposureFor(permissions *j.Object, name string) string {
	if value := object(permissions.Get("exposure")).Get(name); value == "exposed" || value == "discoverable" {
		return value.(string)
	}
	switch name {
	case "presence_write", "display_set", "display_attention", "display_status", "inner_thought_terminate", "generate_image", "edit_image":
		return "exposed"
	}
	return "discoverable"
}
