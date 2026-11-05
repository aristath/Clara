package settings

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"regexp"
	"strings"
)

func stringValue(v any, field string) string {
	s, ok := v.(string)
	if !ok {
		fail("%s must be a string", field)
	}
	return s
}
func stringArray(v any, field string) []any {
	if !stringsOnly(v) {
		fail("%s must be an array of strings", field)
	}
	return array(v)
}
func stringMap(v any, field string) any {
	o := object(v)
	if o == nil {
		fail("%s must be an object", field)
	}
	for _, k := range o.Keys() {
		if _, ok := o.Get(k).(string); !ok {
			fail("%s.%s must be a string", field, k)
		}
	}
	return o
}
func matches(pattern, s string) bool { return regexp.MustCompile(pattern).MatchString(s) }
func validateServer(v any, index int) any {
	r := object(v)
	field := fmt.Sprintf("mcpServers[%d]", index)
	if r == nil {
		fail("%s must be an object", field)
	}
	name := j.Trim(stringValue(r.Get("name"), field+".name"))
	out := j.New("name", name)
	if r.Has("group") {
		if _, ok := r.Get("group").(string); !ok || !matches(`^[a-z][a-z0-9-]{0,63}$`, text(r.Get("group"))) {
			fail("%s.group must be a lowercase group identifier of 1 to 64 characters", field)
		}
		out.Set("group", r.Get("group"))
	}
	for _, key := range []string{"title", "description"} {
		if !r.Has(key) {
			continue
		}
		s := j.Trim(stringValue(r.Get(key), field+"."+key))
		limit := 120
		if key == "description" {
			limit = 500
		}
		if len(j.CodeUnits(s)) > limit {
			fail("%s.%s must be at most %d characters", field, key, limit)
		}
		out.Set(key, s)
	}
	transport, hasTransport := r.Get("transport").(string)
	transport = j.Trim(transport)
	if hasTransport && transport != "stdio" && transport != "http" && transport != "http-adapter" {
		fail("%s.transport must be stdio, http, or http-adapter", field)
	}
	if transport == "http" || transport == "http-adapter" || r.Has("url") {
		var headers any
		if r.Has("headers") {
			headers = stringMap(r.Get("headers"), field+".headers")
		}
		if transport != "http-adapter" {
			transport = "http"
		}
		out.Set("transport", transport)
		out.Set("url", j.Trim(stringValue(r.Get("url"), field+".url")))
		if r.Has("headers") {
			out.Set("headers", headers)
		}
	} else {
		out.Set("transport", "stdio")
		out.Set("command", j.Trim(stringValue(r.Get("command"), field+".command")))
		if r.Has("args") {
			out.Set("args", stringArray(r.Get("args"), field+".args"))
		}
		if r.Has("env") {
			out.Set("env", stringMap(r.Get("env"), field+".env"))
		}
	}
	return out
}
func validateDevice(v any, microphones int) *j.Object {
	r := object(v)
	if r == nil {
		fail("Settings payload must be an object")
	}
	servers, ok := r.Get("mcpServers").([]any)
	if !ok {
		fail("mcpServers must be an array")
	}
	list := []any{}
	names := map[string]bool{}
	duplicate := false
	for i, v := range servers {
		p := object(validateServer(v, i))
		name := text(p.Get("name"))
		if names[name] {
			duplicate = true
		}
		names[name] = true
		list = append(list, p)
	}
	if duplicate {
		fail("mcpServers names must be unique")
	}
	out := j.New("llmBaseUrl", stringValue(r.Get("llmBaseUrl"), "llmBaseUrl"), "llmApiKey", stringValue(r.Get("llmApiKey"), "llmApiKey"), "defaultModel", stringValue(r.Get("defaultModel"), "defaultModel"))
	hb := r.Get("activityHeartbeatMs")
	if hb == nil {
		hb = float64(1500)
	}
	out.Set("activityHeartbeatMs", heartbeat(hb))
	out.Set("mcpServers", list)
	if r.Has("innerVoiceModel") {
		s := j.Trim(stringValue(r.Get("innerVoiceModel"), "innerVoiceModel"))
		if s == "" {
			fail("innerVoiceModel must not be empty")
		}
		out.Set("innerVoiceModel", s)
	}
	if r.Has("contextSize") {
		if !integer(r.Get("contextSize")) || number(r.Get("contextSize")) < 0 {
			fail("contextSize must be a nonnegative integer")
		}
		out.Set("contextSize", r.Get("contextSize"))
	}
	if r.Has("memoryContext") && object(r.Get("memoryContext")) == nil {
		fail("memoryContext must be an object")
	}
	if m := object(r.Get("memoryContext")); m != nil {
		result := j.New()
		if _, ok := m.Get("enabled").(bool); ok {
			result.Set("enabled", m.Get("enabled"))
		}
		if _, ok := m.Get("timeoutMs").(float64); ok {
			result.Set("timeoutMs", math.Max(100, math.Floor(number(m.Get("timeoutMs")))))
		}
		for _, side := range []string{"user", "assistant"} {
			p := object(m.Get(side))
			if p == nil {
				continue
			}
			policy := j.New()
			if finite(p.Get("limit")) {
				policy.Set("limit", math.Max(0, math.Min(100, math.Floor(number(p.Get("limit"))))))
			}
			if finite(p.Get("minScore")) {
				policy.Set("minScore", math.Max(-1, math.Min(1, number(p.Get("minScore")))))
			}
			result.Set(side, policy)
		}
		out.Set("memoryContext", result)
	}
	if r.Has("presenceContextMessages") {
		n := r.Get("presenceContextMessages")
		if !integer(n) || number(n) < 0 {
			fail("presenceContextMessages must be a nonnegative integer")
		}
		out.Set("presenceContextMessages", n)
	}
	if r.Has("chatCompaction") {
		c := object(r.Get("chatCompaction"))
		if c == nil {
			fail("chatCompaction must be an object")
		}
		if !integer(c.Get("recentMessages")) || number(c.Get("recentMessages")) < 0 {
			fail("chatCompaction.recentMessages must be a nonnegative integer")
		}
		model := j.Trim(stringValue(c.Get("model"), "chatCompaction.model"))
		prompt := j.Trim(stringValue(c.Get("prompt"), "chatCompaction.prompt"))
		if model == "" || prompt == "" {
			fail("Compaction model and prompt must not be empty")
		}
		out.Set("chatCompaction", j.New("recentMessages", c.Get("recentMessages"), "model", model, "prompt", prompt))
	}
	levels := array(defaults.Get("reasoningLevels"))
	if r.Has("reasoningLevels") {
		levels = []any{}
		for _, v := range stringArray(r.Get("reasoningLevels"), "reasoningLevels") {
			s := j.Trim(text(v))
			if s == "" || strings.Contains(s, ",") {
				fail("reasoningLevels must contain nonempty labels without commas")
			}
			levels = append(levels, s)
		}
		levels = unique(levels)
		out.Set("reasoningLevels", levels)
	}
	if r.Has("defaultReasoningEffort") {
		s := j.Trim(stringValue(r.Get("defaultReasoningEffort"), "defaultReasoningEffort"))
		if s != "" && !has(levels, s) {
			fail("defaultReasoningEffort must be one of reasoningLevels")
		}
		out.Set("defaultReasoningEffort", s)
	}
	if r.Has("urlSummarizerBaseUrl") {
		out.Set("urlSummarizerBaseUrl", j.Trim(stringValue(r.Get("urlSummarizerBaseUrl"), "urlSummarizerBaseUrl")))
	}
	for _, key := range []string{"audioInputDevices", "audioOutputDevices"} {
		if !r.Has(key) {
			continue
		}
		names := []any{}
		for _, v := range stringArray(r.Get(key), key) {
			s := j.Trim(text(v))
			if len(j.CodeUnits(s)) > 512 || !matches(`^[a-zA-Z0-9_.:-]+$`, s) {
				fail("%s must contain stable audio device names", key)
			}
			names = append(names, s)
		}
		names = unique(names)
		out.Set(key, names)
		if key == "audioInputDevices" && len(names) > microphones {
			fail("More microphones selected than configured transcription instances")
		}
	}
	if r.Has("audioAutoPlay") {
		if _, ok := r.Get("audioAutoPlay").(bool); !ok {
			fail("audioAutoPlay must be a boolean")
		}
		out.Set("audioAutoPlay", r.Get("audioAutoPlay"))
	}
	for _, key := range []string{"speechVolume", "breathingVolume"} {
		if !r.Has(key) {
			continue
		}
		v := r.Get(key)
		if !finite(v) || number(v) < 0 || number(v) > 1 {
			fail("%s must be a number between 0 and 1", key)
		}
		out.Set(key, v)
	}
	if r.Has("wakeWord") {
		w := object(r.Get("wakeWord"))
		if w == nil {
			fail("wakeWord must be an object")
		}
		if _, ok := w.Get("enabled").(bool); !ok {
			fail("wakeWord.enabled must be a boolean")
		}
		phrase := j.Trim(stringValue(w.Get("phrase"), "wakeWord.phrase"))
		if !matches(`^[A-Za-z][A-Za-z ':-]{0,63}$`, phrase) {
			fail("Wake phrase must be 1-64 English letters, spaces or punctuation")
		}
		session := j.Trim(stringValue(w.Get("sessionId"), "wakeWord.sessionId"))
		if session != "" && !matches(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, session) {
			fail("Select a valid voice chat")
		}
		if w.Get("enabled") == true && session == "" {
			fail("Select a chat before enabling wake-word listening")
		}
		threshold := w.Get("threshold")
		if !finite(threshold) || number(threshold) < 0.1 || number(threshold) > 0.9 {
			fail("Wake threshold must be 0.1-0.9")
		}
		if w.Has("mode") && w.Get("mode") != "wake" && w.Get("mode") != "always-on" {
			fail("Invalid listening mode")
		}
		n := j.New()
		if truth(w.Get("mode")) {
			n.Set("mode", w.Get("mode"))
		}
		n.Set("enabled", w.Get("enabled"))
		n.Set("phrase", phrase)
		n.Set("sessionId", session)
		n.Set("threshold", threshold)
		out.Set("wakeWord", n)
	}
	if r.Has("browserSearchBaseUrl") {
		out.Set("browserSearchBaseUrl", j.Trim(stringValue(r.Get("browserSearchBaseUrl"), "browserSearchBaseUrl")))
	}
	if r.Has("toolPermissions") {
		out.Set("toolPermissions", normalizedPermissions(r.Get("toolPermissions")))
	}
	if r.Has("toolIntentGuard") {
		out.Set("toolIntentGuard", normalizedGuard(r.Get("toolIntentGuard")))
	}
	if r.Has("autonomy") {
		out.Set("autonomy", normalizedAutonomy(r.Get("autonomy")))
	}
	if s := object(r.Get("soulUpdate")); s != nil {
		out.Set("soulUpdate", j.New("enabled", s.Get("enabled") != false))
	}
	if r.Has("memoryEngine") {
		engine := j.Trim(text(r.Get("memoryEngine")))
		if engine == "legacy" {
			out.Set("memoryEngine", "legacy")
		} else {
			out.Set("memoryEngine", "songya")
		}
	}
	if m := object(r.Get("memoryStore")); m != nil {
		n := j.New()
		for _, key := range []string{"userId", "collectionName", "embeddingModel", "embeddingBaseUrl", "embeddingApiKey"} {
			if s, ok := m.Get(key).(string); ok {
				n.Set(key, j.Trim(s))
			}
		}
		for _, key := range []string{"revisionPrompt", "reviewPrompt", "organizationPrompt"} {
			if m.Has(key) {
				n.Set(key, stringValue(m.Get(key), "memoryStore."+key))
			}
		}
		if _, ok := m.Get("embeddingDims").(float64); ok {
			n.Set("embeddingDims", math.Max(1, math.Floor(number(m.Get("embeddingDims")))))
		}
		if _, ok := m.Get("duplicateThreshold").(float64); ok {
			n.Set("duplicateThreshold", math.Max(0, math.Min(1, number(m.Get("duplicateThreshold")))))
		}
		for _, key := range []string{"organizationNeighbors"} {
			if m.Has(key) {
				value := jsNumber(m.Get(key))
				if math.IsNaN(value) || math.IsInf(value, 0) || value < 1 {
					fail("memoryStore.%s must be positive", key)
				}
				n.Set(key, math.Round(value))
			}
		}
		out.Set("memoryStore", n)
	}
	return out
}
func validateUser(v any, workspace string) *j.Object {
	r := object(v)
	if r == nil {
		fail("User preferences payload must be an object")
	}
	if r.Has("contextSize") || r.Has("memoryContext") {
		fail("contextSize and memoryContext are shared device settings; save them through /api/settings/device")
	}
	path := j.Trim(stringValue(r.Get("workspace"), "workspace"))
	if path == "" {
		path = workspace
	}
	out := j.New("workspace", path)
	if r.Has("defaultBreathingPreset") {
		s := stringValue(r.Get("defaultBreathingPreset"), "defaultBreathingPreset")
		if s != "" && !matches(`^[a-z0-9-]{1,100}\.wav$`, s) && !matches(`^sfx:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`, s) {
			fail("defaultBreathingPreset must be a saved breathing or sound preset")
		}
		out.Set("defaultBreathingPreset", s)
	}
	return out
}
func checkFields(v, schema *j.Object, prefix string) {
	for _, key := range schema.Keys() {
		if !v.Has(key) {
			continue
		}
		value, kind := v.Get(key), schema.Get(key)
		path := prefix + key
		if child := object(kind); child != nil {
			if object(value) == nil {
				fail("Invalid device settings field: %s", path)
			}
			checkFields(object(value), child, path+".")
			continue
		}
		valid := false
		switch kind {
		case "number":
			valid = finite(value)
		case "strings":
			valid = stringsOnly(value)
		case "string":
			_, valid = value.(string)
		case "boolean":
			_, valid = value.(bool)
		case "array":
			_, valid = value.([]any)
		case "object":
			valid = object(value) != nil
		case "stringRecord":
			valid = object(value) != nil
			if valid {
				for _, v := range object(value).Values() {
					if _, ok := v.(string); !ok {
						valid = false
						break
					}
				}
			}
		}
		if !valid {
			fail("Invalid device settings field: %s", path)
		}
	}
}
func parseDevice(data []byte) *j.Object {
	v, err := j.Decode(data)
	if err != nil || object(v) == nil {
		fail("Device settings must contain a JSON object")
	}
	o := object(v)
	checkFields(o, fields, "")
	if a, ok := o.Get("mcpServers").([]any); ok {
		schema := j.New("title", "string", "group", "string", "description", "string", "transport", "string", "command", "string", "url", "string", "args", "strings", "env", "stringRecord", "headers", "stringRecord")
		for _, v := range a {
			r := object(v)
			if r == nil {
				fail("Invalid device settings field: mcpServers.name")
			}
			if _, ok := r.Get("name").(string); !ok {
				fail("Invalid device settings field: mcpServers.name")
			}
			checkFields(r, schema, "mcpServers.")
		}
	}
	return o
}
