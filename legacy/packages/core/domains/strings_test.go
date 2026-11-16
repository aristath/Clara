package domains

import (
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCentralModelTextIsRequiredForToolExposureAndRendering(t *testing.T) {
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	text, err := h.llmString("tool_results.execution_error", map[string]any{"tool_name": "fixture", "error": "2026-05-13 09:30:00"})
	if err != nil || !strings.Contains(text, "2026-05-13 09:30:00") {
		t.Fatal(text, err)
	}
	if _, err := h.llmString("tool_results.execution_error", nil); err == nil || !strings.Contains(err.Error(), `Missing variable "tool_name"`) {
		t.Fatal("Missing variables silently blanked model text", err)
	}
	entries, err := h.toolEntries()
	if err != nil {
		t.Fatal(err)
	}
	found, skill, playbook := false, false, false
	ctx := j.New("agentAvailable", true, "reasoningLevels", []any{"quick", "thorough"}, "skills", []any{j.New("name", "imagegen", "description", "Images")})
	for _, raw := range entries {
		entry := objectValue(raw)
		if entry.Get("playbook") != nil {
			continue
		}
		definition, err := h.toolDefinition(entry, ctx, "user-1")
		if err != nil {
			t.Fatal(err)
		}
		if err := h.localizeToolDefinition(definition, ctx); err != nil {
			t.Fatal(entry.Get("name"), err)
		}
		if entry.Get("name") == "load_skill" {
			skill = true
			if string(j.Encode(objectValue(toolProperties(definition).Get("name")).Get("enum"))) != `["imagegen"]` {
				t.Fatal("Skill catalogue lost current skill names")
			}
		}
		if entry.Get("name") == "run_playbook" {
			playbook = true
			if toolProperties(definition).Has("mode") || string(j.Encode(objectValue(toolProperties(definition).Get("reasoning_effort")).Get("enum"))) != `["quick","thorough"]` {
				t.Fatal("Playbook tool lost configured reasoning labels or gained an unsupported mode")
			}
		}
		if entry.Get("name") == "conversation_memory_write" {
			found = true
			want, err := h.llmString("tools.conversation_memory_write.description", nil)
			if err != nil || objectValue(definition.Get("function")).Get("description") != want {
				t.Fatal("Tool description lost central ownership", err)
			}
			want, err = h.llmString("tools.conversation_memory_write.parameters.content.description", nil)
			if err != nil || objectValue(toolProperties(definition).Get("content")).Get("description") != want || toolProperties(definition).Has("event_at") {
				t.Fatal("Memory content contract changed", err)
			}
		}
	}
	if !found || !skill || !playbook {
		t.Fatal("Memory, skill or playbook tool missing from registry", found, skill, playbook)
	}
	missing := j.New("type", "function", "function", j.New("name", "missing_test_tool", "description", "Hardcoded fallback", "parameters", j.New("properties", j.New())))
	if err := h.localizeToolDefinition(missing, j.New()); err == nil || !strings.Contains(err.Error(), `Missing LLM string "tools.missing_test_tool.description"`) {
		t.Fatal("Unowned tool text silently replaced central text", err)
	}
}
