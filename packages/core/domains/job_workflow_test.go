package domains

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func workflowRuntime(t *testing.T) (*executionRuntime, *j.Object) {
	t.Helper()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			return j.New(), nil
		}
		if action == "jobProvider" && objectValue(args).Get("command") == "list" {
			return j.New("host", "workflow-test", "calls", []any{}), nil
		}
		return nil, errors.New("workflow attempted a physical callback")
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "workflow-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	job, err := profile.Enqueue(j.New("name", "foreach", "callId", "workflow", "owner", j.New("userId", "user-1", "runId", "parent", "profile", "chat", "workspace", filepath.Join(h.root, "users/user-1")),
		"args", j.New("items", []any{"first", "second"}, "concurrency", "2", "body", j.New("tool", "read_file", "args", j.New("path", j.New("$loop", "item")))), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := x.startWorkflow(context.Background(), job)
	if err != nil || objectValue(accepted).Get("ok") != true {
		t.Fatal("workflow was not accepted", accepted, err)
	}
	if _, err := x.jobCall("user-1", "claim", job.Get("id")); err != nil {
		t.Fatal(err)
	}
	if _, err := x.jobCall("user-1", "pending", job.Get("id"), []any{j.New("kind", "workflow", "id", job.Get("id"))}, accepted); err != nil {
		t.Fatal(err)
	}
	value, err := x.jobCall("user-1", "get", job.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	return x, objectValue(value)
}

func TestNativeWorkflowDriverUsesCanonicalChildrenAndConfiguredPolicy(t *testing.T) {
	x, job := workflowRuntime(t)
	ctx := context.Background()
	if result, err := x.pollWorkflow(ctx, job); result != nil || err != nil {
		t.Fatal(result, err)
	}
	children, err := x.jobCall("user-1", "children", job.Get("id"))
	if err != nil || len(values(children)) != 2 {
		t.Fatal("configured concurrency did not admit both canonical children", children, err)
	}
	for index, value := range values(children) {
		child := objectValue(value)
		owner := objectValue(child.Get("owner"))
		if owner.Get("parentJobId") != job.Get("id") || owner.Get("userId") != "user-1" || owner.Get("profile") != "chat" {
			t.Fatal("child execution context changed", child)
		}
		if len(values(child.Get("resources"))) != 1 {
			t.Fatal("execution.json resource policy was not applied", child)
		}
		full, err := x.jobCall("user-1", "get", child.Get("id"))
		if err != nil || objectValue(objectValue(full).Get("args")).Get("path") != []string{"first", "second"}[index] {
			t.Fatal("typed iteration arguments changed", full, err)
		}
		if _, err := x.jobCall("user-1", "finish", child.Get("id"), "succeeded", j.New("ok", true, "text", "Read once")); err != nil {
			t.Fatal(err)
		}
	}
	result, err := x.pollWorkflow(ctx, job)
	if err != nil || result.Get("ok") != true || objectValue(result.Get("data")).Get("completed") != float64(2) {
		t.Fatal("canonical child outcomes were not collected", result, err)
	}
}

func TestNativeWorkflowUnavailableLiveObservationCannotAdmitChildren(t *testing.T) {
	x, job := workflowRuntime(t)
	previous := x.handler.effect
	x.handler.effect = func(ctx context.Context, action, user string, value any) (any, error) {
		if objectValue(objectValue(value).Get("liveRun")) != nil {
			return nil, errors.New("live observation storage is unavailable")
		}
		return previous(ctx, action, user, value)
	}
	reply := x.handler.liveRuns.Call(context.Background(), j.New("command", "create", "userId", "user-1", "sessionId", "", "id", "unobserved"))
	if reply.Get("storage") != true {
		t.Fatal("fixture did not interrupt native live retention", reply)
	}
	_, err := x.pollWorkflow(context.Background(), job)
	var unavailable *conversations.JobStorageError
	if !errors.As(err, &unavailable) {
		t.Fatal("unavailable live state became an empty running set", err)
	}
	children, err := x.jobCall("user-1", "children", job.Get("id"))
	if err != nil || len(values(children)) != 0 {
		t.Fatal("unknown live state admitted work", children, err)
	}
}

func TestNativeWorkflowCancellationUsesSameChildOwner(t *testing.T) {
	x, job := workflowRuntime(t)
	if _, err := x.pollWorkflow(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	if err := x.cancelWorkflow(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	children, err := x.jobCall("user-1", "children", job.Get("id"))
	if err != nil || len(values(children)) != 2 {
		t.Fatal(children, err)
	}
	for _, value := range values(children) {
		if objectValue(value).Get("status") != "cancelled" {
			t.Fatal("child cancellation used another execution owner", value)
		}
	}
}
