package response

import (
	"errors"
	"strings"

	conversations "github.com/aristath/go-conversations"
	settings "github.com/aristath/go-settings"
)

func ModelConnection(base, key, priority any) *Object {
	if base == nil {
		base = "http://localhost:8080/v1"
	}
	if key == nil {
		key = "local"
	}
	if priority == nil {
		priority = "normal"
	}
	return New("baseURL", base, "apiKey", key, "priority", priority)
}

// ModelRoute consumes trusted profile facts from the session owner and settings
// data from its single owner. It never opens another settings/conversation store.
func ModelRoute(input *Object) (*Object, error) {
	s := obj(input.Get("settings"))
	kind, profile := text(input.Get("kind")), text(input.Get("profile"))
	inner := conversations.IsInnerProfile(profile)
	subconscious := inner || (kind == "chat" && profile == "chat" && input.Get("brain") == "subconscious")
	patch := New()
	base, key := s.Get("llmBaseUrl"), s.Get("llmApiKey")
	model := s.Get("defaultModel")
	if subconscious {
		model = s.Get("innerVoiceModel")
		if model == nil {
			model = "subconcious" // Existing configured router alias.
		}
		connection := obj(input.Get("connection"))
		base, key = connection.Get("baseUrl"), connection.Get("apiKey")
		patch.Merge(New("defaultModel", model, "llmBaseUrl", base, "llmApiKey", key))
	}
	if inner && kind == "chat" {
		patch.Set("toolIntentGuard", obj(s.Get("toolIntentGuard")).Copy().Merge(New("enabled", false)))
	}
	if kind == "chat" && !truth(model) {
		return nil, errors.New("No model selected — configure one in settings")
	}
	priority := "normal"
	if kind == "chat" {
		priority = "interactive"
		if truth(input.Get("background")) {
			priority = "background"
		}
	} else if inner {
		priority = "background"
	}
	reasoning := ModelReasoning(input)
	out := New("overrides", patch, "model", model, "client", ModelConnection(base, key, priority), "subconsciousModel", subconscious, "reasoningLevels", reasoning.Get("levels"))
	if reasoning.Has("effort") {
		out.Set("effectiveReasoningEffort", reasoning.Get("effort"))
	}
	if temperature := ModelTemperature(input.Get("temperature"), input.Get("agentTemperature")); temperature != nil {
		out.Set("effectiveTemperature", temperature)
	}
	return out, nil
}

// ModelReasoning is shared by model routing and retained playbook/job hosts.
func ModelReasoning(input *Object) *Object {
	levels, effort := settings.ReasoningOptions(obj(input.Get("settings")))
	defaultEffort := effort
	kind := text(input.Get("kind"))
	selected := input.Get("selectedEffort")
	has := func(wanted any) bool {
		label, ok := wanted.(string)
		if !ok {
			return false
		}
		for _, level := range levels {
			if value, ok := level.(string); ok && value == label {
				return true
			}
		}
		return false
	}
	worker := kind == "isolated" || (kind == "chat" && truth(input.Get("worker")) && selected != "off")
	if worker {
		effort = ""
		if len(levels) > 0 {
			effort = text(levels[0])
		}
	}
	if has(selected) || (kind == "chat" && len(levels) > 0 && selected == "off") {
		effort = text(selected)
	}
	if kind == "chat" && truth(input.Get("newThought")) && (effort == "" || effort == "off") {
		_, effort = settings.ReasoningOptions(obj(input.Get("settings")))
		if effort == "off" {
			effort = ""
			for _, level := range levels {
				if level != "off" {
					effort = text(level)
					break
				}
			}
		}
	}
	out := New("levels", levels)
	if defaultEffort != "" {
		out.Set("defaultEffort", defaultEffort)
	}
	if kind == "playbook" && input.Has("selectedEffort") {
		out.Set("effort", selected)
	} else if effort != "" {
		out.Set("effort", effort)
	}
	return out
}

func ModelTemperature(selected, agent any) any {
	if selected != nil && finite(num(selected)) {
		return num(selected)
	}
	return agent
}

func SubconsciousConnection(s *Object) *Object {
	base := s.Get("llmBaseUrl")
	if base == nil {
		base = "http://127.0.0.1:8080/v1"
	}
	return New("baseUrl", strings.TrimSuffix(text(base), "/"), "apiKey", s.Get("llmApiKey"))
}
