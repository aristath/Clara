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

func TestBundledInstructionsKeepConsultationAndSharedOverlayGuidance(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	// Native application roots are explicit; another cwd must not redirect them.
	t.Chdir(t.TempDir())
	skill, err := h.chatInstruction("load-skill", "consult-magi")
	if err != nil {
		t.Fatal(err)
	}
	loaded := objectValue(skill.Get("result"))
	if loaded.Get("id") != "consult-magi" || !strings.Contains(stringValue(loaded.Get("description")), "MAGI") || !strings.Contains(stringValue(loaded.Get("content")), "spawn_agent") || !strings.Contains(stringValue(loaded.Get("content")), "Use `consult_magi`") {
		t.Fatal("Bundled consultation skill lost its supported workflow", string(j.Encode(skill)))
	}
	agent, err := h.chatInstruction("resolve-agent", "magi")
	if err != nil || objectValue(agent.Get("result")).Get("id") != "magi" {
		t.Fatal("Native agent discovery depended on the process cwd", err, string(j.Encode(agent)))
	}
	list, err := h.chatInstruction("list-skills", "")
	if err != nil || len(values(list.Get("result"))) == 0 {
		t.Fatal("Native bundled skill list was empty", err)
	}
	for _, row := range values(list.Get("result")) {
		if objectValue(row).Has("version") {
			t.Fatal("Skill metadata exposed an implementation hash", string(j.Encode(row)))
		}
	}
	content, err := os.ReadFile(filepath.Join(h.appRoot, "data/skills/create-skill/SKILL.md"))
	if err != nil || !strings.Contains(string(content), "@/skills/<skill-name>/SKILL.md") {
		t.Fatal("Skill creation no longer targets the shared overlay", err)
	}
}
