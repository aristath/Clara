package playbooks

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The unchanged TS queue supervisor produced these complete canonical records.
// Exercise its record boundary through the direct Runtime used by native Core.
func TestQueuedExecutionMatchesAllOriginalTypeScriptRecords(t *testing.T) {
	data, err := os.ReadFile("testdata/queue-execution-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	cases := array(object(decoded).Get("cases"))
	if len(cases) != 12 {
		t.Fatal("predecessor scenario coverage changed", len(cases))
	}
	const hash = "sha256:7a0d51990e36cab304671d707b44620162030241a8634fa8889b3d1b73f3daff"
	for _, value := range cases {
		row := object(value)
		name := text(row.Get("name"))
		t.Run(name, func(t *testing.T) {
			runtime := NewRuntime(t.TempDir())
			t.Cleanup(func() {
				if err := runtime.Close(); err != nil {
					t.Error(err)
				}
			})
			change := func(method string, args ...any) any {
				t.Helper()
				publication, err := runtime.Prepare(j.New("method", method, "args", args))
				if err != nil {
					t.Fatal(method, err)
				}
				if err := runtime.Commit(publication); err != nil {
					t.Fatal(method, err)
				}
				return array(publication.Value)[0]
			}
			read := func(method string, args ...any) any {
				t.Helper()
				value, err := runtime.Read(method, args...)
				if err != nil {
					t.Fatal(method, err)
				}
				return value
			}
			schedule, mode := "playbook:fixture:queue", "queued"
			if name == "manual" {
				schedule, mode = "playbook:fixture:manual", "manual"
			}
			change("enqueueWorkItem", j.New("id", "work", "scheduleId", schedule, "playbookId", "fixture", "runAsUserId", "user-1", "title", "Requested title", "inputs", j.New("source", "retained"), "reasoningEffort", "medium"), float64(1000))
			existing := name == "matching resume" || name == "changed resume" || name == "missing hash" || name == "step history" || name == "fresh hash refresh"
			if existing {
				var previous any = "sha256:changed"
				if name == "matching resume" {
					previous = hash
				} else if name == "missing hash" {
					previous = nil
				}
				change("createPlaybookRun", j.New("id", "work", "playbookId", "fixture", "playbookHash", previous, "mode", mode, "runAsUserId", "user-1", "workItemId", "work", "reasoningEffort", "high"), float64(1000))
				if name == "matching resume" || name == "changed resume" || name == "missing hash" {
					change("updatePlaybookRun", "work", j.New("startedAt", float64(500)), float64(1000))
				}
				if name == "step history" {
					change("upsertPlaybookRunStep", j.New("runId", "work", "stepId", "previous", "stepType", "prompt", "status", "succeeded"), float64(1000))
				}
			}
			change("recoverInterruptedWorkItems", float64(1000))
			change("recoverInterruptedPlaybookRuns", float64(1000))
			change("claimQueuedExecution", float64(1000))
			change("markWorkItemRunning", "work", float64(1000))
			definition := j.New("id", "fixture", "name", "Fixture", "hash", hash)
			var model any = "fixture"
			if name == "missing definition" {
				definition = nil
			} else if name == "missing model" {
				model = ""
				definition.Del("hash")
			}
			prepared := object(change("prepareQueuedExecution", "work", definition, model, float64(1000)))
			pumped := float64(0)
			if prepared.Get("run") != nil {
				pumped = 1
				if name == "thrown" {
					change("finishWorkItem", "work", "error", "host integration failed", float64(1000))
				} else {
					status, terminal := "done", "succeeded"
					var problem any
					if name == "failed" {
						status, terminal, problem = "error", "failed", "Step failed"
					} else if name == "cancelled" {
						status, terminal = "cancelled", "cancelled"
					}
					change("updatePlaybookRun", "work", j.New("status", terminal, "error", problem), float64(1000))
					change("finishQueuedExecution", "work", status, float64(1000))
				}
			}
			got := j.New("pumped", pumped, "work", read("getWorkItem", "work"), "run", read("getPlaybookRun", "work"), "steps", read("listPlaybookRunSteps", "work"), "events", read("listPlaybookRunEvents", "work"))
			if !j.DeepEqual(got, row.Get("result")) {
				t.Fatal("predecessor canonical queue decision changed", string(j.Encode(got)), string(j.Encode(row.Get("result"))))
			}
		})
	}
}
