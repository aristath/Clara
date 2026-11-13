package playbooks

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDefinitionHashTracksExecutionInputsAndSourcesWithoutDisplayOrRuntimeState(t *testing.T) {
	base := j.New("id", "daily-research", "name", "Daily Research", "enabled", true, "schedule", nil, "steps", []any{j.New("id", "summarize", "type", "prompt", "config", j.New("prompt", "Summarize this."))})
	hash := func(value *Object) string {
		t.Helper()
		got, _, err := definitionContentHash(value)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	original := hash(base)
	if !strings.HasPrefix(original, "sha256:") || len(original) != 71 || hash(j.Clone(base).(*Object)) != original {
		t.Fatal("Definition identity is unstable")
	}
	for _, patch := range []*Object{j.New("verbatimInputs", []any{}), j.New("runAs", "global"), j.New("name", "Renamed", "description", "Different", "enabled", false, "schedule", "0 9 * * *", "schedulePolicy", j.New("staleAfterSeconds", 3600, "runWhen", "idle", "priority", 5))} {
		if hash(base.Copy().Merge(patch)) != original {
			t.Fatal("Display/default metadata invalidated an execution checkpoint", jsonText(patch))
		}
	}
	for _, patch := range []*Object{j.New("verbatimInputs", []any{"prompt"}), j.New("runAs", "caller"), j.New("cwd", "@/playbooks/other"), j.New("steps", []any{j.New("id", "summarize", "type", "prompt", "config", j.New("prompt", "Different instructions"))})} {
		if hash(base.Copy().Merge(patch)) == original {
			t.Fatal("Changed execution reused an obsolete checkpoint", jsonText(patch))
		}
	}
	if hash(base.Copy().Merge(j.New("verbatimInputs", []any{"entities", "prompt"}))) != hash(base.Copy().Merge(j.New("verbatimInputs", []any{"prompt", "entities", "prompt"}))) {
		t.Fatal("Equivalent verbatim input declarations changed identity")
	}
	dir := t.TempDir()
	for _, name := range []string{"playbook.js", "files.mjs", "select.md"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	folder := base.Copy().Merge(j.New("playbookDir", dir))
	original = hash(folder)
	if err := os.WriteFile(filepath.Join(dir, "playbook.json"), []byte(`{"name":"Display metadata"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, ".work"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".work", "checkpoint.js"), []byte("runtime state"), 0600); err != nil {
		t.Fatal(err)
	}
	if hash(folder) != original {
		t.Fatal("Runtime checkpoint or metadata invalidated source identity")
	}
	for _, name := range []string{"playbook.js", "files.mjs", "select.md"} {
		before := hash(folder)
		if err := os.WriteFile(filepath.Join(dir, name), []byte("Changed "+name), 0600); err != nil {
			t.Fatal(err)
		}
		if hash(folder) == before {
			t.Fatal("Source edit failed to invalidate checkpoint", name)
		}
	}
}
