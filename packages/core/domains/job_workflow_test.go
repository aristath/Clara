package domains

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func workflowRuntime(t *testing.T, live func(*j.Object) (any, error)) (*executionRuntime, *j.Object) {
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
		if action == "jobContext" && user == "user-1" {
			return live(objectValue(args))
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
	x, job := workflowRuntime(t, func(input *j.Object) (any, error) {
		if input.Get("command") != "running" {
			t.Fatal("tool-only workflow requested live queue ownership", input)
		}
		return []any{}, nil
	})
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
	for _, live := range []func(*j.Object) (any, error){
		func(*j.Object) (any, error) { return nil, errors.New("live observer is restarting") },
		func(*j.Object) (any, error) { return nil, nil },
	} {
		x, job := workflowRuntime(t, live)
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
}

func TestNativeWorkflowCancellationUsesSameChildOwner(t *testing.T) {
	aborts := 0
	x, job := workflowRuntime(t, func(input *j.Object) (any, error) {
		switch input.Get("command") {
		case "running":
			return []any{}, nil
		case "abort":
			aborts++
			return nil, nil
		}
		return nil, errors.New("unexpected live callback")
	})
	if _, err := x.pollWorkflow(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	if err := x.cancelWorkflow(context.Background(), job); err != nil {
		t.Fatal(err)
	}
	children, err := x.jobCall("user-1", "children", job.Get("id"))
	if err != nil || aborts != 1 || len(values(children)) != 2 {
		t.Fatal(children, err, aborts)
	}
	for _, value := range values(children) {
		if objectValue(value).Get("status") != "cancelled" {
			t.Fatal("child cancellation used another execution owner", value)
		}
	}
}
