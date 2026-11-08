package playbooks

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The frozen TS captures used a controlled child completion. Keep those exact
// writes while exercising the actual native identity and canonical store owner.
func TestNestedExecutionMatchesTypeScriptRecords(t *testing.T) {
	raw, err := os.ReadFile("testdata/nested-execution-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	baseline, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	cases := array(object(baseline).Get("cases"))
	if len(cases) != 11 {
		t.Fatalf("nested predecessor case inventory changed: %d", len(cases))
	}
	for _, value := range cases {
		row := object(value)
		t.Run(text(row.Get("name")), func(t *testing.T) {
			name := text(row.Get("name"))
			f := testFiles(t, t.TempDir())
			call := func(method string, args ...any) (any, error) {
				fn := func() (any, error) { return f.call(method, args, 1000) }
				if mutation(method) || method == "prepareNestedExecution" {
					return f.atomic(uuid(), fn)
				}
				return fn()
			}
			must := func(method string, args ...any) any {
				t.Helper()
				result, err := call(method, args...)
				if err != nil {
					t.Fatalf("%s: %v", method, err)
				}
				return result
			}
			must("createPlaybookRun", j.New("id", "parent", "playbookId", "parent", "mode", "manual", "runAsUserId", "user-1"))
			id, err := nestedInvocation("parent", "call:0", "child", []any{"parent"})
			if err != nil {
				t.Fatal(err)
			}
			definition := j.New("id", "child", "name", "Child", "enabled", true, "schedule", nil, "steps", []any{})
			inputs, effort, user := j.New("source", "original"), "medium", "user-1"
			pumped := 0
			invoke := func() (string, error) {
				hash, _, err := definitionContentHash(definition)
				if err != nil {
					return "", err
				}
				input := j.New("id", id, "parentRunId", "parent", "callId", "call:0", "playbookId", "child", "playbookHash", hash,
					"reasoningEffort", effort, "mode", "manual", "triggeringUserId", user, "runAsUserId", user, "title", "Child", "inputs", inputs)
				if name == "permission metadata" {
					input.Set("permissionScope", j.New("profile", "playbooks", "sessionId", "session"))
				}
				if name == "tool origin" {
					input.Set("toolJobId", "job-origin")
				}
				prepared, err := call("prepareNestedExecution", input)
				if err != nil {
					return "", err
				}
				if result := object(prepared); result.Has("output") {
					return text(result.Get("output")), nil
				}
				pumped++
				if name != "missing output" {
					must("appendPlaybookRunEvent", id, "node:complete", j.New("type", "node:complete", "id", "work", "label", "Work", "output", "nested output"), "work")
					must("upsertPlaybookRunStep", j.New("runId", id, "stepId", "work", "stepType", "shell", "status", "succeeded"))
				}
				must("updatePlaybookRun", id, j.New("status", "succeeded"))
				completed, err := call("prepareNestedExecution", input)
				return text(object(completed).Get("output")), err
			}
			output, failure := invoke()
			switch name {
			case "fresh", "permission metadata", "tool origin", "missing output":
			default:
				switch name {
				case "failed", "cancelled":
					must("updatePlaybookRun", id, j.New("status", name, "error", "previous "+name))
				case "changed definition":
					definition.Set("steps", []any{j.New("id", "new", "type", "shell", "label", "New", "config", j.New("command", "printf new"))})
				case "changed inputs":
					inputs = j.New("source", "changed")
				case "changed reasoning":
					effort = "high"
				case "changed user":
					user = "other"
				}
				output, failure = invoke()
			}
			actual := j.New("value", output)
			if failure != nil {
				actual = j.New("error", failure.Error())
			}
			actual.Merge(j.New("pumped", pumped, "runs", must("listPlaybookRuns"), "steps", must("listPlaybookRunSteps", id),
				"childEvents", must("listPlaybookRunEvents", id), "parentEvents", must("listPlaybookRunEvents", "parent")))
			if !j.DeepEqual(actual, row.Get("result")) {
				t.Fatalf("native canonical records differ\n got %s\nwant %s", j.Encode(actual), j.Encode(row.Get("result")))
			}
		})
	}
}
