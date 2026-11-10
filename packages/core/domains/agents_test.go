package domains

import (
	"math"
	"os"
	"path/filepath"

	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAgentTemperatureAndPromptTemplateRemainApplicationValues(t *testing.T) {
	root := t.TempDir()
	for path, text := range map[string]string{
		"data/agents/tester.md":       "---\nname: Tester\ntemperature: " + strings.Repeat("9", 400) + "\nskills:\n  - active\n---\nBody.",
		"data/skills/active/SKILL.md": "---\nname: Active\n---\nInstructions.",
		"data/llm-strings.json":       `{"strings":{"agents.skill_block":"\n{{skill_name}}: {{content}}"}}`,
	} {
		path = filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	h := New(root, root, "user-1", nil)
	reply := h.privateCall(j.New("domain", "instructions", "op", "resolve-agent", "id", "tester"))
	if reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	agent := reply.Get("result").(*j.Object)
	if !math.IsInf(agent.Get("temperature").(float64), 1) || agent.Get("systemPrompt") != "Body.\nActive: Instructions." {
		t.Fatalf("application projection changed: %s", j.Encode(agent))
	}
	if err := os.Remove(filepath.Join(root, "data/llm-strings.json")); err != nil {
		t.Fatal(err)
	}
	withoutSkills := h.privateCall(j.New("domain", "instructions", "op", "resolve-agent", "id", "tester", "skills", false))
	if withoutSkills.Get("error") != nil || withoutSkills.Get("result").(*j.Object).Get("systemPrompt") != "Body." {
		t.Fatalf("disabled skill loading still required its template: %s", j.Encode(withoutSkills))
	}
}
