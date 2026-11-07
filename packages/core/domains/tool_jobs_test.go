package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobControlToolsMatchActualTypeScriptCallbacks(t *testing.T) {
	data, err := os.ReadFile("testdata/job-tools-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	rows := values(objectValue(fixture).Get("captures"))
	if len(rows) != 55 {
		t.Fatal("Missing original job-control captures", len(rows))
	}
	for _, value := range rows {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			if err := os.MkdirAll(filepath.Join(root, "users", "user-1", "actions"), 0700); err != nil {
				t.Fatal(err)
			}
			h := New(root, app, "user-1", func(context.Context, string, string, any) (any, error) { return j.New("active", []any{}), nil })
			t.Cleanup(h.Close)
			q := j.New("op", row.Get("tool"), "args", row.Get("args"), "context", row.Get("context"), "directory", filepath.Join(root, "users", "user-1", "chats"), "executionHost", "job-tools-test", "toolInvocation", j.New("user", "user-1", "name", row.Get("tool")), "callId", row.Get("label"), "now", float64(1700000000000), "stage", "job-control-result", "jobControlReply", row.Get("job"))
			if row.Get("missing") == true || objectValue(row.Get("expected")).Has("error") {
				q.Set("stage", "job-control")
			}
			got := h.jobToolStep(context.Background(), q)
			expected := objectValue(row.Get("expected"))
			result, err := j.Decode(j.Encode(got.Get("result")))
			if err != nil || got.Get("error") != expected.Get("error") || !j.DeepEqual(result, expected.Get("result")) {
				t.Fatalf("Native %s; predecessor %s", j.Encode(got), j.Encode(expected))
			}
		})
	}
}

func TestJobControlCallbacksUseTheExistingNativeOwner(t *testing.T) {
	for _, operation := range []string{"tool_job_status", "tool_job_cancel", "tool_job_wait"} {
		t.Run(operation, func(t *testing.T) {
			root := t.TempDir()
			app, _ := filepath.Abs("../../..")
			h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "jobProvider" {
					return j.New("host", "job-tools-test", "calls", []any{}, "status", "done", "receipt", "controlled-delivery", "value", false), nil
				}
				return j.New("active", []any{}), nil
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "job-tools-test"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "users", "user-1", "written.txt")
			job, err := profile.Enqueue(j.New("name", "write_file", "callId", "original", "args", j.New("path", path, "content", "Written once", "append", true), "owner", j.New("userId", "user-1", "runId", "original-run", "profile", "playbooks", "workspace", filepath.Dir(path)), "resources", []any{}, "dependencies", []any{}))
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			completed := invokeUntilCompleted(t, h, ctx, "user-1", operation, j.New("job_id", job.Get("id")), j.New("executionHost", "job-tools-test", "callId", "control"))
			if completed.Get("error") != nil {
				t.Fatal(string(j.Encode(completed)))
			}
			result := objectValue(completed.Get("result"))
			switch operation {
			case "tool_job_status":
				if objectValue(result.Get("data")).Get("status") != "queued" {
					t.Fatal(string(j.Encode(result)))
				}
			case "tool_job_cancel":
				if objectValue(result.Get("data")).Get("status") != "cancelled" {
					t.Fatal(string(j.Encode(result)))
				}
			case "tool_job_wait":
				if result.Get("ok") != true {
					t.Fatal(string(j.Encode(result)))
				}
				bytes, err := os.ReadFile(path)
				if err != nil || string(bytes) != "Written once" {
					t.Fatal(string(bytes), err)
				}
			}
			if operation != "tool_job_wait" {
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Fatal("observation/cancellation executed the target", err)
				}
			}
		})
	}
}

func TestJobControlKeepsKnownUnavailableResultsForRepair(t *testing.T) {
	for _, operation := range []string{"tool_job_status", "tool_job_wait", "tool_job_cancel"} {
		t.Run(operation, func(t *testing.T) {
			root := t.TempDir()
			app, _ := filepath.Abs("../../..")
			h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "jobProvider" {
					return j.New("host", "job-tools-test", "calls", []any{}, "status", "done", "receipt", "controlled-delivery", "value", false), nil
				}
				return j.New("active", []any{}), nil
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "job-tools-test"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			job, err := profile.Enqueue(j.New("name", "run_shell", "callId", "saved", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "saved-run", "workspace", root), "resources", []any{}, "dependencies", []any{}))
			if err != nil {
				t.Fatal(err)
			}
			original := j.New("ok", true, "text", "Original accepted result")
			if _, err := x.jobCall("user-1", "finish", job.Get("id"), "succeeded", original); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "users", "user-1", "actions")
			if err := os.Rename(path, path+".held"); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if _, err := os.Stat(path + ".held"); err == nil {
					_ = os.Remove(path)
					_ = os.Rename(path+".held", path)
				}
			}()
			args := j.New("job_id", job.Get("id"))
			first := h.InvokeTool(context.Background(), "user-1", operation, args, j.New("executionHost", "job-tools-test", "callId", "repair"))
			if first.Get("retryable") != true || first.Get("next") == nil || first.Get("result") != nil {
				t.Fatal("unavailable accepted work became missing or completed", string(j.Encode(first)))
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(path+".held", path); err != nil {
				t.Fatal(err)
			}
			args.Set("job_id", "later-unrelated-id")
			repaired := invokeUntilCompleted(t, h, context.Background(), "user-1", operation, nil, j.New("next", first.Get("next")))
			if repaired.Get("error") != nil {
				t.Fatal(string(j.Encode(repaired)))
			}
			result := objectValue(repaired.Get("result"))
			if operation != "tool_job_wait" {
				result = objectValue(objectValue(result.Get("data")).Get("result"))
			}
			if !j.DeepEqual(result, original) {
				t.Fatal("repair lost the accepted result or original ID", string(j.Encode(repaired)))
			}
		})
	}
}

func TestJobControlCannotReadAnotherProfilesJob(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", func(context.Context, string, string, any) (any, error) { return j.New("active", []any{}), nil })
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "job-tools-test"))
	if err != nil {
		t.Fatal(err)
	}
	other, err := x.profile("user-2")
	if err != nil {
		t.Fatal(err)
	}
	job, err := other.Enqueue(j.New("name", "read_file", "callId", "private", "args", j.New(), "owner", j.New("userId", "user-2", "runId", "private-run", "workspace", root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = x.profile("user-1"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"tool_job_status", "tool_job_wait", "tool_job_cancel"} {
		reply := h.InvokeTool(context.Background(), "user-1", name, j.New("job_id", job.Get("id")), j.New("executionHost", "job-tools-test", "callId", name))
		if reply.Get("error") != "Tool job not found" || reply.Get("result") != nil {
			t.Fatal("foreign job exposed", string(j.Encode(reply)))
		}
	}
}
