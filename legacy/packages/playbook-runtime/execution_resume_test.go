package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"testing"
)

func TestExecutionResume(t *testing.T) {
	for _, tc := range []struct{ name, kind, status, policy, override, output, failure, checkpoint string }{
		{name: "fresh"},
		{name: "output", kind: "prompt", status: "succeeded", output: "cached"},
		{name: "empty output", kind: "shell", status: "succeeded"},
		{name: "missing output", kind: "prompt", status: "succeeded", output: "missing", failure: "has no durable output event"},
		{name: "prompt interrupted", kind: "prompt", status: "interrupted", policy: "auto"},
		{name: "shell uncertain", kind: "shell", status: "interrupted", policy: "auto", failure: "inspect its outcome"},
		{name: "shell idempotent", kind: "shell", status: "interrupted", policy: "idempotent"},
		{name: "non-resumable", kind: "tool", status: "interrupted", policy: "non_resumable", failure: "is marked non_resumable"},
		{name: "current metadata", kind: "shell", status: "interrupted", policy: "auto", override: "idempotent"},
		{name: "shell not dispatched", kind: "shell", status: "interrupted", policy: "auto", checkpoint: "{}"},
		{name: "shell confirmed result", kind: "shell", status: "interrupted", policy: "auto", checkpoint: `{"call:0":"retained"}`},
		{name: "shell uncertain intent", kind: "shell", status: "interrupted", policy: "auto", checkpoint: `{"call:0:run":"accepted"}`, failure: "inspect its outcome"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := testFiles(t, t.TempDir())
			id := `loop[0]/work"quoted`
			meta := j.New()
			_, err := f.atomic(uuid(), func() (any, error) {
				if _, err := f.createRun(j.New("id", "run", "playbookId", "fixture", "mode", "manual", "runAsUserId", "user-1"), 1); err != nil {
					return nil, err
				}
				if tc.kind == "" {
					return nil, nil
				}
				if _, err := f.upsertStep(j.New("runId", "run", "stepId", id, "stepType", tc.kind, "status", tc.status, "resumePolicy", tc.policy), 2); err != nil {
					return nil, err
				}
				if tc.status == "succeeded" && tc.output != "missing" {
					return nil, f.appendEvent("run", "node:complete", j.New("type", "node:complete", "id", `work"quoted`, "output", tc.output), id, 3)
				}
				return nil, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if tc.override != "" {
				meta.Set(`work"quoted`, j.New("stepType", tc.kind, "resumePolicy", tc.override))
			}
			cwd := ""
			if tc.checkpoint != "" {
				cwd = t.TempDir()
				values, err := j.Decode([]byte(tc.checkpoint))
				if err != nil {
					t.Fatal(err)
				}
				if err := saveExecutionCheckpoint(executionCheckpointPath(cwd, "run", `work"quoted`, "loop[0]"), object(values)); err != nil {
					t.Fatal(err)
				}
			}
			value, err := f.executionResume("run", meta, cwd)
			if tc.failure != "" {
				if err == nil || !strings.Contains(err.Error(), tc.failure) || !strings.Contains(err.Error(), id) {
					t.Fatalf("Wrong resume failure: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc.kind == "" {
				if value != nil {
					t.Fatalf("Fresh run has resume state: %v", value)
				}
				return
			}
			result := object(value)
			if tc.status == "succeeded" && object(result.Get("outputs")).Get(id) != tc.output {
				t.Fatalf("Output changed: %s", j.Encode(value))
			}
			if tc.status == "interrupted" && j.String(array(result.Get("interrupted"))[0]) != id {
				t.Fatalf("Interrupted instance lost: %s", j.Encode(value))
			}
		})
	}
}
