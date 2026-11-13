package response

import (
	"testing"
)

func TestModelRoutesUseConfiguredLabelsConnectionsAndProfiles(t *testing.T) {
	s := New("defaultModel", "configured", "innerVoiceModel", "configured-inner", "llmBaseUrl", "http://configured/v1", "llmApiKey", "configured-key", "reasoningLevels", []any{"quick", "deep"}, "defaultReasoningEffort", "deep", "toolIntentGuard", New("enabled", true))
	for _, test := range []struct {
		kind, profile, brain, priority, effort string
		worker, background, thought            bool
		selected                               any
	}{
		{"chat", "chat", "normal", "interactive", "deep", false, false, false, nil},
		{"chat", "chat", "subconscious", "interactive", "off", false, false, false, "off"},
		{"chat", "inner_thought", "normal", "background", "quick", true, true, false, "removed-label"},
		{"chat", "inner_autonomy", "normal", "background", "off", true, true, false, "off"},
		{"chat", "chat", "normal", "background", "quick", true, true, false, nil},
		{"chat", "chat", "normal", "interactive", "deep", false, false, true, "off"},
		{"playbook", "playbooks", "normal", "normal", "deep", false, false, false, nil},
		{"playbook", "inner_thought", "normal", "background", "deep", false, false, false, nil},
		{"isolated", "", "normal", "normal", "quick", false, false, false, "removed-label"},
	} {
		input := New("settings", s, "kind", test.kind, "profile", test.profile, "brain", test.brain, "worker", test.worker, "background", test.background, "newThought", test.thought, "connection", New("baseUrl", "http://global/v1", "apiKey", "global-key"))
		if test.selected != nil {
			input.Set("selectedEffort", test.selected)
		}
		before := js(input)
		route, err := ModelRoute(input)
		if err != nil || route.Get("effectiveReasoningEffort") != test.effort || obj(route.Get("client")).Get("priority") != test.priority || before != js(input) {
			t.Fatalf("%+v: %s %v; input mutated=%v", test, js(route), err, before != js(input))
		}
		inner := test.profile == "inner_thought" || test.profile == "inner_autonomy"
		sub := inner || test.brain == "subconscious"
		model, base, key := "configured", "http://configured/v1", "configured-key"
		if sub {
			model, base, key = "configured-inner", "http://global/v1", "global-key"
		}
		if route.Get("model") != model || route.Get("subconsciousModel") != sub || obj(route.Get("client")).Get("baseURL") != base || obj(route.Get("client")).Get("apiKey") != key {
			t.Fatal(js(route))
		}
		if inner && test.kind == "chat" && obj(obj(route.Get("overrides")).Get("toolIntentGuard")).Get("enabled") != false {
			t.Fatal(js(route))
		}
	}
	for _, selected := range []any{nil, "off", "custom"} {
		route, err := ModelRoute(New("settings", s.Copy().Merge(New("reasoningLevels", []any{})), "kind", "chat", "profile", "chat", "selectedEffort", selected))
		if err != nil || route.Has("effectiveReasoningEffort") {
			t.Fatal(route, err)
		}
	}
	route, err := ModelRoute(New("settings", s, "kind", "playbook", "selectedEffort", nil))
	if err != nil || !route.Has("effectiveReasoningEffort") || route.Get("effectiveReasoningEffort") != nil {
		t.Fatal(route, err)
	}
	if ModelTemperature("3", 0.2) != float64(3) || ModelTemperature(nil, 0.2) != 0.2 {
		t.Fatal("temperature lost equivalent input or configured fallback")
	}
}

func TestReasoningConfigurationKeepsDefaultsAndExplicitEmptyLevels(t *testing.T) {
	for _, row := range []struct {
		settings *Object
		levels   string
		effort   any
	}{
		{New(), `["low","medium","xhigh"]`, "xhigh"},
		{New("reasoningLevels", []any{}), `[]`, nil},
		{New("reasoningLevels", []any{"custom-quick", "custom-deep"}, "defaultReasoningEffort", "custom-deep"), `["custom-quick","custom-deep"]`, "custom-deep"},
		{New("reasoningLevels", []any{"off", "deep"}, "defaultReasoningEffort", "off"), `["off","deep"]`, "off"},
		{New("reasoningLevels", []any{"deep"}, "defaultReasoningEffort", "removed"), `["deep"]`, "deep"},
		{New("defaultReasoningEffort", " medium "), `["low","medium","xhigh"]`, "medium"},
		{New("defaultReasoningEffort", ""), `["low","medium","xhigh"]`, "xhigh"},
	} {
		before := js(row.settings)
		for _, selected := range []any{nil, false, 3, "removed"} {
			actual := ModelReasoning(New("settings", row.settings, "selectedEffort", selected))
			if js(actual.Get("levels")) != row.levels || actual.Get("effort") != row.effort || actual.Get("defaultEffort") != row.effort || before != js(row.settings) {
				t.Fatal("Configured reasoning defaults changed", js(row.settings), selected, js(actual))
			}
		}
	}
	actual := ModelReasoning(New("settings", New("reasoningLevels", []any{"quick", "deep"}, "defaultReasoningEffort", "deep"), "selectedEffort", "quick"))
	if actual.Get("effort") != "quick" || actual.Get("defaultEffort") != "deep" {
		t.Fatal("Selected label changed its configured default", js(actual))
	}
}
