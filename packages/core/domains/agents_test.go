package domains

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	instructions "github.com/aristath/go-instructions"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAgentApplicationMatchesCapturedTypeScriptResults(t *testing.T) {
	data, err := os.ReadFile("../../instructions/testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Initial    map[string]string
		Operations []struct {
			Name     string
			Args     []any
			Expected struct{ Value any }
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	for path, text := range fixture.Initial {
		path = filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	h := New(filepath.Join(root, "overlay"), root, "user-1", nil)
	for _, index := range []int{7, 8, 9, 10, 28} {
		sample := fixture.Operations[index]
		if index == 28 {
			if _, err := h.instruction(instructions.Request{Op: "delete-skill", ID: "other"}); err != nil {
				t.Fatal(err)
			}
		}
		input := j.New("domain", "instructions", "op", "list-agents")
		if sample.Name == "resolveAgent" {
			input.Set("op", "resolve-agent")
			input.Set("id", sample.Args[0])
			if len(sample.Args) > 1 {
				input.Set("skills", sample.Args[1].(map[string]any)["skills"])
			}
		}
		reply := h.privateCall(input)
		if reply.Get("error") != nil {
			t.Fatalf("%d: %s", index, j.Encode(reply))
		}
		var actual any
		if err := json.Unmarshal(j.Encode(reply.Get("result")), &actual); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(actual, sample.Expected.Value) {
			t.Fatalf("%d %s: got %s, want %v", index, sample.Name, j.Encode(reply.Get("result")), sample.Expected.Value)
		}
	}
}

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
