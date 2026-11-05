package domains

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	instructions "github.com/aristath/go-instructions"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestInstructionsApplicationReplaysCapturedResultsAndFiles(t *testing.T) {
	data, err := os.ReadFile("../../instructions/testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := value.(*j.Object)
	root := t.TempDir()
	initial := fixture.Get("initial").(*j.Object)
	for _, path := range initial.Keys() {
		full := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(full), 0777); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(initial.Get(path).(string)), 0666); err != nil {
			t.Fatal(err)
		}
	}
	h := New(filepath.Join(root, "overlay"), root, "user-1", nil)
	defer h.Close()
	for index, value := range fixture.Get("operations").([]any) {
		op := value.(*j.Object)
		name := op.Get("name").(string)
		args := op.Get("args").([]any)
		operation := map[string]string{"loadSkill": "load-skill", "listSkills": "list-skills", "listSkillRecords": "skill-records", "listAgents": "list-agents", "resolveAgent": "resolve-agent", "sanitizeSkillId": "sanitize-id", "uniqueSkillId": "unique-id", "saveSkill": "save-skill", "deleteSkill": "delete-skill", "resetSkillOverlay": "reset-skill"}[name]
		if operation == "" {
			t.Fatalf("unmapped captured operation %s", name)
		}
		q := instructions.Request{Op: operation}
		if len(args) > 0 {
			q.ID = args[0].(string)
		}
		if len(args) > 1 {
			switch name {
			case "saveSkill":
				if err := json.Unmarshal(j.Encode(args[1]), &q.Input); err != nil {
					t.Fatal(err)
				}
			case "uniqueSkillId":
				if err := json.Unmarshal(j.Encode(args[1]), &q.Existing); err != nil {
					t.Fatal(err)
				}
			case "resolveAgent":
				if enabled, ok := args[1].(*j.Object).Get("skills").(bool); ok {
					q.Skills = &enabled
				}
			}
		}
		result, err := h.instruction(q)
		actual := map[string]any{"value": result}
		if err != nil {
			actual = map[string]any{"error": map[string]any{"message": strings.ReplaceAll(err.Error(), root, "<root>")}}
		}
		// Empty descriptions already round-trip in the native package. Preserve
		// that accepted repair instead of recreating the predecessor's bad YAML.
		if index == 36 || index == 37 {
			if err != nil {
				t.Fatalf("empty description became unreadable: %v", err)
			}
			skill := result.(map[string]any)
			if skill["id"] != "empty" || skill["description"] != "" || skill["content"] != "\n\n" || skill["disabled"] != true {
				t.Fatal(skill)
			}
			continue
		}
		if index == 46 || index == 47 {
			if err != nil {
				t.Fatal(err)
			}
			ids := []any{}
			for _, skill := range result.([]map[string]any) {
				ids = append(ids, skill["id"])
			}
			want := `["core","disabled","empty","other"]`
			if index == 47 {
				want = `["core","child","other"]`
			}
			if string(j.Encode(ids)) != want {
				t.Fatalf("repaired discovery changed: %s", j.Encode(ids))
			}
			continue
		}
		encoded, err := json.Marshal(actual)
		if err != nil {
			t.Fatal(err)
		}
		normalized, err := j.Decode([]byte(strings.ReplaceAll(string(encoded), root, "<root>")))
		got, _ := j.Canonical(normalized)
		want, _ := j.Canonical(op.Get("expected"))
		if err != nil || got != want {
			t.Fatalf("%d %s: got %s, want %s (%v)", index, name, encoded, j.Encode(op.Get("expected")), err)
		}
	}
	files, err := capturedFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range fixture.Get("files").([]any) {
		file := value.(*j.Object)
		if file.Get("path") == "overlay/skills/empty/SKILL.md" {
			bytes, _ := base64.StdEncoding.DecodeString(file.Get("data").(string))
			file.Set("data", base64.StdEncoding.EncodeToString([]byte(strings.ReplaceAll(string(bytes), "description: \n", "description: \"\"\n"))))
		}
	}
	got, _ := j.Canonical(files)
	want, _ := j.Canonical(fixture.Get("files"))
	if got != want {
		t.Fatalf("captured instruction files changed: %s, want %s", j.Encode(files), j.Encode(fixture.Get("files")))
	}
}
