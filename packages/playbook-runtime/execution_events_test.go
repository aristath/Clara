package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func TestExecutionRecordsMatchPredecessor(t *testing.T) {
	raw, err := os.ReadFile("testdata/execution-records-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, value := range array(object(decoded).Get("cases")) {
		row := object(value)
		t.Run(text(row.Get("name")), func(t *testing.T) {
			f := testFiles(t, t.TempDir())
			call := func(op string, args ...any) any {
				t.Helper()
				fn := func() (any, error) { return f.call(op, args, 1000) }
				var result any
				var err error
				if mutation(op) || op == "recordExecutionEvent" {
					result, err = f.atomic(uuid(), fn)
				} else {
					result, err = fn()
				}
				if err != nil {
					t.Fatalf("%s: %v", op, err)
				}
				return result
			}
			call("enqueueWorkItem", j.New("id", "run", "scheduleId", "manual", "playbookId", "fixture", "runAsUserId", "user-1"))
			call("claimNextWorkItem")
			call("markWorkItemRunning", "run")
			call("createPlaybookRun", j.New("id", "run", "playbookId", "fixture", "mode", "manual", "runAsUserId", "user-1", "workItemId", "run"))
			metadata := executionMetadata(array(executionTarget(object(row.Get("playbook"))).Get("steps")))
			commands := array(row.Get("commands"))
			for i := 0; i < len(commands); i++ {
				command := object(commands[i])
				op := text(command.Get("op"))
				args := array(command.Get("args"))
				if op == "appendPlaybookRunEvent" {
					event := object(args[2])
					kind := text(event.Get("type"))
					following := -1
					switch kind {
					case "node:start", "node:waiting", "node:complete":
						following = 2
					case "node:skip", "node:error":
						following = 1
					}
					if following >= 0 {
						failure := call("recordExecutionEvent", "run", event, metadata, "medium", row.Get("shutdown"))
						if kind == "node:error" && failure != "Step \""+text(event.Get("label"))+"\" failed: "+text(event.Get("error")) {
							t.Fatalf("Failure changed: %v", failure)
						}
						i += following
						continue
					}
				}
				call(op, args...)
			}
			result := j.New("run", call("getPlaybookRun", "run"), "steps", call("listPlaybookRunSteps", "run"), "events", call("listPlaybookRunEvents", "run"), "work", call("getWorkItem", "run"))
			got, _ := j.Canonical(result)
			want, _ := j.Canonical(row.Get("result"))
			if got != want {
				t.Fatalf("Run records changed:\n got %s\nwant %s", j.Encode(result), j.Encode(row.Get("result")))
			}
		})
	}
}
