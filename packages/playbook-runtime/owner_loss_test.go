package playbooks

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestLostExecutionOwnerPreservesConfirmedOutputAndTerminalResults(t *testing.T) {
	for _, original := range []string{"running", "succeeded", "failed", "cancelled", "interrupted"} {
		t.Run(original, func(t *testing.T) {
			root := t.TempDir()
			runtime := NewRuntime(root)
			defer runtime.Close()
			op := func(method string, args ...any) *Object { return j.New("method", method, "args", args) }
			publish := func(operations ...any) []any {
				t.Helper()
				publication, err := runtime.Prepare(operations...)
				if err != nil {
					t.Fatal(err)
				}
				if err := runtime.Commit(publication); err != nil {
					t.Fatal(err)
				}
				return publication.Value
			}
			publish(
				op("enqueueWorkItem", j.New("id", "accepted", "playbookId", "original", "scheduleId", "manual", "runAsUserId", "user-1"), float64(1)),
				op("claimNextWorkItem", float64(2)),
				op("markWorkItemRunning", "accepted", float64(3)),
				op("createPlaybookRun", j.New("id", "accepted", "playbookId", "original", "mode", "manual", "runAsUserId", "user-1", "status", original, "error", "original diagnostic", "workItemId", "accepted"), float64(3)),
				op("recordExecutionEvent", "accepted", j.New("type", "node:complete", "id", "saved", "output", "Already accepted α🐾"), j.New("saved", j.New("stepType", "tool")), nil, false, float64(4)),
				op("upsertPlaybookRunStep", j.New("runId", "accepted", "stepId", "pending", "stepType", "orchestrator", "status", "running"), float64(5)),
				op("updatePlaybookRun", "accepted", j.New("status", original, "error", "original diagnostic"), float64(6)),
			)
			saved, err := runtime.Read("getPlaybookRunStep", "accepted", "saved")
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(filepath.Join(root, runPath("accepted"), "meta.json"))
			if err != nil {
				t.Fatal(err)
			}
			interrupted := publish(op("interruptQueuedExecution", "accepted", "Inspect the original accepted effect before resuming", float64(10)))
			want := original
			if want == "running" {
				want = "interrupted"
			}
			if object(interrupted[0]).Get("status") != want {
				t.Fatal("lost owner changed a confirmed terminal result", original, string(j.Encode(interrupted)))
			}
			run, err := runtime.Read("getPlaybookRun", "accepted")
			if err != nil || object(run).Get("status") != want {
				t.Fatal("interruption was not canonical", err, j.Encode(run))
			}
			if original != "running" {
				after, err := os.ReadFile(filepath.Join(root, runPath("accepted"), "meta.json"))
				if err != nil || string(before) != string(after) {
					t.Fatal("owner loss rewrote a confirmed terminal run", err)
				}
			}
			step, err := runtime.Read("getPlaybookRunStep", "accepted", "saved")
			if err != nil || !j.DeepEqual(step, saved) {
				t.Fatal("owner loss changed confirmed step metadata", err)
			}
			output, err := runtime.Read("getPlaybookStepOutput", "accepted", "saved")
			if err != nil || output != "Already accepted α🐾" {
				t.Fatal("owner loss discarded accepted step output", err, output)
			}
			pending, err := runtime.Read("getPlaybookRunStep", "accepted", "pending")
			wantStep := "running"
			if original == "running" {
				wantStep = "interrupted"
			}
			if err != nil || object(pending).Get("status") != wantStep {
				t.Fatal("interruption changed unrelated terminal history", err, j.Encode(pending))
			}
			work, err := runtime.Read("getWorkItem", "accepted")
			if err != nil || object(work).Get("status") != completionStatus(want) {
				t.Fatal("work and canonical outcome disagree", err, j.Encode(work))
			}
			state, err := os.ReadFile(filepath.Join(root, "state.json"))
			if err != nil {
				t.Fatal(err)
			}
			publish(op("interruptQueuedExecution", "accepted", "A later observation must not change the original result", float64(20)))
			after, err := os.ReadFile(filepath.Join(root, "state.json"))
			if err != nil || string(state) != string(after) {
				t.Fatal("interruption replay allocated another revision or event", err)
			}
			events, err := runtime.Read("listPlaybookRunEvents", "accepted")
			if err != nil {
				t.Fatal(err)
			}
			failures := 0
			for _, event := range array(events) {
				if object(event).Get("eventType") == "run_error" {
					failures++
				}
			}
			wantFailures := 0
			if original == "running" {
				wantFailures = 1
			}
			if failures != wantFailures {
				t.Fatal("interruption duplicated or fabricated a failure event", failures, wantFailures)
			}
		})
	}
}
