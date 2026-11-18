package domains

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Preserve the predecessor's exact .json values and path placeholders through
// the preparation owners used by native structured actions.
func TestNativePlaybookStructuredArgumentPreparation(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("argument preparation invoked inference") })
	h := f.pump.x.handler
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	sibling := filepath.Join(h.root, "playbooks", "future-playbook")
	if err := os.MkdirAll(sibling, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sibling, "playbook.json"), j.Encode(j.New("name", "Future playbook", "cwd", sibling)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sibling, "playbook.js"), []byte(`await finish("unused");`), 0600); err != nil {
		t.Fatal(err)
	}
	target := j.New("id", "demo-playbook", "cwd", dir, "steps", []any{})
	a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
	if err != nil {
		t.Fatal(err)
	}
	item := j.New("title", "Food log", "all_day", true, "metadata", j.New("kind", "log", "domain", "food"), "at", j.New("year", 2026, "month", 5, "day", 29), "duration", nil, "recurrence", nil)
	for _, test := range []struct {
		name, tool string
		args, want *j.Object
		items      []any
		usesCwd    bool
	}{
		{"typed values", "event_item_add", j.New("title", "{{item.title}}", "all_day", "{{item.all_day.json}}", "metadata", "{{item.metadata.json}}", "at", "{{item.at.json}}", "duration", "{{item.duration.json}}", "recurrence", "{{item.recurrence.json}}"), item, []any{string(j.Encode(item))}, false},
		{"path placeholders", "read_file", j.New("path", "PLAYBOOK_CWD/input.json", "current", "Playbook_CWD()/output.json", "sibling", `Playbook_CWD("future-playbook")/output.json`, "env", "$PLAYBOOK_CWD", "bracedEnv", "${PLAYBOOK_CWD}"), j.New("path", filepath.Join(dir, "input.json"), "current", filepath.Join(dir, "output.json"), "sibling", filepath.Join(sibling, "output.json"), "env", "$PLAYBOOK_CWD", "bracedEnv", "${PLAYBOOK_CWD}"), []any{}, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			step := j.New("id", "prepare", "type", "tool", "config", j.New("tool", test.tool, "args", test.args))
			value, err := h.playbookInterpret("tool-input", step, []any{}, test.items)
			if err != nil {
				t.Fatal(err)
			}
			prepared := objectValue(value)
			usesCwd, err := a.path("valueUsesPlaybookCwd", prepared.Get("args"), nil)
			if err != nil || usesCwd != test.usesCwd || prepared.Get("toolName") != test.tool {
				t.Fatal("tool name or workspace requirement changed", value, usesCwd, err)
			}
			args, err := a.path("expandToolArguments", prepared.Get("args"), j.New("tool", test.tool))
			if err != nil || !j.DeepEqual(args, test.want) {
				t.Fatalf("argument types or placeholders changed: %s; want %s; %v", j.Encode(args), j.Encode(test.want), err)
			}
		})
	}
}
