package domains

import (
	"context"
	"errors"
	"path/filepath"

	conversations "github.com/aristath/go-conversations"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func workflowHandle(job *j.Object) bool {
	for _, value := range values(job.Get("external")) {
		if objectValue(value).Get("kind") == "workflow" {
			return true
		}
	}
	return false
}

func (x *executionRuntime) workflowErrors() (*j.Object, error) {
	messages := j.New()
	for _, entry := range []struct{ field, key string }{
		{"string", "tool_errors.string_required"},
		{"required", "tool_errors.field_required"},
		{"number", "tool_errors.finite_number_required"},
	} {
		text, err := x.handler.llmString(entry.key, map[string]any{"field": "{field}"})
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		messages.Set(entry.field, text)
	}
	return messages, nil
}

// Called by the native registry's workflow effect after its argument preparation
// and authorization. The current canonical job is the coordinator itself.
func (x *executionRuntime) startWorkflow(ctx context.Context, job *j.Object) (any, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	messages, err := x.workflowErrors()
	if err != nil {
		return nil, err
	}
	return x.jobCall(jobUser(job), "workflowStart", job.Get("id"), messages)
}

func (x *executionRuntime) pollWorkflow(ctx context.Context, job *j.Object) (*j.Object, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	messages, err := x.workflowErrors()
	if err != nil {
		return nil, err
	}
	policies, err := x.handler.executionPolicies()
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	user := jobUser(job)
	live, err := x.handler.liveRuns.Running(user)
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	running := []any{}
	for _, value := range live {
		running = append(running, objectValue(value).Get("sessionId"))
	}
	value, err := x.jobCall(user, "workflowPlan", j.New("id", job.Get("id"), "running", running,
		"userId", user, "policies", policies, "errors", messages))
	if err != nil {
		return nil, err
	}
	plan := objectValue(value)
	if plan.Get("wake") == true {
		if plan.Get("changed") == true {
			if err := x.handler.notifyChatQueue(user, "", false); err != nil {
				return nil, conversations.JobStorageUnavailable(err.Error())
			}
		}
		if reply := x.handler.chatQueueLifecycle(ctx, j.New("command", "start", "user", user)); reply.Has("error") {
			return nil, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
		}
	}
	return objectValue(plan.Get("result")), nil
}

func (h *Handler) executionPolicies() (*j.Object, error) {
	data, err := storage.ReadFile(filepath.Join(h.appRoot, "data/tools/execution.json"))
	if err != nil {
		return nil, err
	}
	policies, err := j.Decode(data)
	if err != nil || objectValue(policies) == nil {
		return nil, errors.New("Workflow execution policy needs repair")
	}
	return objectValue(policies), nil
}

func (x *executionRuntime) cancelWorkflow(ctx context.Context, job *j.Object) error {
	user := jobUser(job)
	value, err := x.jobCall(user, "workflowCancel", job.Get("id"))
	if err != nil {
		return err
	}
	plan := objectValue(value)
	for _, value := range values(plan.Get("sessions")) {
		session := stringValue(value)
		run, err := x.handler.liveRuns.Lookup(user, session, "")
		if err != nil {
			return err
		}
		if err := x.handler.abortConversationTarget(ctx, user, session, j.New("runId", run.Get("id")), false); err != nil {
			return err
		}
	}
	return x.handler.cancelConversationJobs(ctx, user, values(plan.Get("children")))
}
