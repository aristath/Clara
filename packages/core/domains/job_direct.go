package domains

import (
	"context"
	"errors"
	"path/filepath"
	"strings"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Immediate callers share the same driver, live host and invocation receipts.
// Their original raw result is not a queued job outcome, and only the caller's
// publication acknowledgement may retire its receipt.
func (x *executionRuntime) directInvocation(user string, input *j.Object) *j.Object {
	ctx := x.host.ObservationContext()
	request := objectValue(input.Get("input"))
	if jobUser(request) != user {
		return fileReply(nil, errors.New("Tool job owner does not match the execution context"))
	}
	if stringValue(request.Get("callId")) == "" || stringValue(objectValue(request.Get("owner")).Get("runId")) == "" {
		return fileReply(nil, errors.New("A stable tool invocation identity is required"))
	}
	name := stringValue(request.Get("name"))
	data := objectValue(input.Get("toolContext"))
	key := jobInvocation(request)
	job := request.Copy().Merge(j.New("id", key, "callId", key, "direct", true))
	next, err := x.toolContinuation(ctx, job)
	if err != nil {
		return executionFailure(input, err)
	}
	if input.Get("command") == "ack-invoke" {
		if next != nil && next.Get("completed") == nil {
			return fileReply(nil, errors.New("Tool outcome is not ready for publication acknowledgement"))
		}
		if next.Get("stage") != "workflow-result" && rawWorkflowResultMode(name, objectValue(next.Get("completed"))) != "" {
			return executionFailure(input, conversations.JobStorageUnavailable("Workflow result awaits terminal publication"))
		}
		if next.Get("publicationJobId") != nil {
			job.Set("id", next.Get("publicationJobId"))
			current, err := x.jobCall(user, "getMetadata", job.Get("id"))
			if err != nil {
				return executionFailure(input, err)
			}
			if status := objectValue(current).Get("status"); status == "queued" || status == "running" {
				// A replay can reach its caller before the original driver has
				// saved the outcome. Keep its adoption receipt until that save.
				return executionFailure(input, conversations.JobStorageUnavailable("Accepted tool result awaits canonical job settlement"))
			}
		}
		ready, err := x.acknowledgeTool(ctx, job)
		if err == nil && !ready {
			err = conversations.JobStorageUnavailable("Tool outcome is not ready for publication acknowledgement")
		}
		if err == nil {
			job.Set("status", "succeeded") // Terminal acknowledgement, not a persisted job status.
			err = x.acknowledgeProviders(ctx, job, false)
		}
		if err != nil {
			return executionFailure(input, err)
		}
		return j.New("result", true)
	}
	if completed := objectValue(next.Get("completed")); completed != nil {
		// This read survives stopped admission and needs no callback or slot.
		if next.Get("stage") == "workflow-result" || rawWorkflowResultMode(name, completed) == "" {
			return completed.Copy()
		}
	}
	profile, err := x.profile(user)
	if err != nil {
		return executionFailure(input, err)
	}
	selected := j.New("executionCwd", x.handler.appRoot, "directory", filepath.Join(x.handler.root, "users", user, "chats"))
	owner := objectValue(request.Get("owner"))
	for _, field := range []string{"profile", "sessionId", "messageId", "parentJobId", "parentIteration", "playbookRunId", "workspace"} {
		if owner.Has(field) {
			selected.Set(field, owner.Get(field))
		}
	}
	selected.Merge(data)
	if !selected.Has("invocationId") {
		selected.Set("invocationId", key)
	}
	invoke := func(call context.Context) (any, error) {
		if !immediateTool(name) {
			return x.queuedRawInvocation(call, user, input, request, job, profile, selected), nil
		}
		if err := x.registerToolContext(call, job, selected); err != nil {
			return nil, err
		}
		reply, err := x.invokeToolReply(call, job, false)
		if err == nil && reply.Get("next") == nil {
			// Even null/unavailable or preparation errors have a stable direct
			// reply. Retain them in the existing receipt before returning.
			q := toolInvocationFrame(user, name, objectValue(request.Get("args")), selected.Copy().Merge(j.New("callId", key)))
			reply = x.handler.retainToolReply(x.host.ObservationContext(), q, reply)
			if reply.Get("receiptPending") == true {
				return nil, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
			}
		}
		return reply, err
	}
	var value any
	if input.Get("command") == "cancel-invoke" {
		cause := context.Canceled
		if input.Get("shutdown") == true {
			cause = conversations.ErrJobShutdown
		}
		value, err = profile.CancelDirect(x.host.ObservationContext(), key, cause, func(call context.Context) (any, error) {
			cancelled, stop := context.WithCancelCause(call)
			stop(cause)
			return invoke(cancelled)
		})
		if err == nil {
			if reply := objectValue(value); reply.Get("error") != nil {
				return reply
			}
			return j.New("result", true)
		}
	} else {
		// A transport disconnect only stops observation. Explicit cancellation
		// and host drain address this same live entry by its stable identity.
		value, err = profile.RunDirect(x.host.ObservationContext(), key, invoke)
	}
	if err != nil {
		return executionFailure(input, err)
	}
	if reply := objectValue(value); reply.Get("retryable") == true && reply.Get("next") != nil {
		return reply
	}
	return objectValue(value).Without("next", "delay", "receiptPending")
}

func (x *executionRuntime) queuedRawInvocation(ctx context.Context, user string, input, request, observation *j.Object, profile *conversations.JobExecutor, selected *j.Object) *j.Object {
	name, key := stringValue(request.Get("name")), jobInvocation(request)
	observing := x.host.ObservationContext()
	next, err := x.toolContinuation(observing, observation)
	if err != nil {
		return executionFailure(input, err)
	}
	if completed := objectValue(next.Get("completed")); completed != nil {
		if next.Get("stage") == "workflow-result" || rawWorkflowResultMode(name, completed) == "" {
			return completed.Copy()
		}
	}
	entries, err := x.handler.toolEntries()
	if err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	known := strings.HasPrefix(name, "mcp__") && objectValue(selected.Get("selectedMcp")) != nil
	for _, value := range entries {
		known = known || objectValue(value).Get("name") == name
	}
	if !known {
		q := toolInvocationFrame(user, name, objectValue(request.Get("args")), selected.Copy().Merge(j.New("callId", key)))
		reply := x.handler.retainToolReply(observing, q, j.New("result", nil))
		if reply.Get("receiptPending") == true {
			return executionFailure(input, conversations.JobStorageUnavailable(stringValue(reply.Get("error"))))
		}
		return reply.Without("next", "delay")
	}
	policies, err := x.handler.executionPolicies()
	if err != nil {
		return executionFailure(input, conversations.JobStorageUnavailable(err.Error()))
	}
	resources := conversations.ExecutionResources(objectValue(policies.Get(name)), user)
	request = request.Copy().Merge(j.New("resources", resources))
	if input.Get("command") == "cancel-invoke" {
		job, err := profile.Enqueue(request.Copy().Merge(j.New("cancelRequested", true)))
		if err == nil {
			job, err = profile.Cancel(observing, stringValue(job.Get("id")))
		}
		if err != nil {
			return executionFailure(input, err)
		}
		next, err := x.toolContinuation(observing, observation)
		if err != nil {
			return executionFailure(input, err)
		}
		if next.Get("completed") == nil {
			if next == nil {
				next = toolInvocationFrame(user, name, objectValue(request.Get("args")), selected.Copy().Merge(j.New("callId", key)))
			}
			next.Set("publicationJobId", job.Get("id"))
			reply := x.handler.retainToolReply(observing, next, fileReply(job.Get("result"), nil))
			if reply.Get("receiptPending") == true {
				return executionFailure(input, conversations.JobStorageUnavailable(stringValue(reply.Get("error"))))
			}
		}
		return j.New("result", true)
	}
	selected.Set("callerPublication", true)
	if err := x.registerToolContext(observing, request, selected); err != nil {
		return executionFailure(input, err)
	}
	var job *j.Object
	if rawWorkflowResultMode(name, nil) != "" {
		job, err = profile.Dispatch(ctx, request)
	} else {
		job, err = profile.DispatchCallback(ctx, request)
	}
	if err != nil {
		return executionFailure(input, err)
	}
	next, err = x.toolContinuation(observing, observation)
	if err != nil {
		return executionFailure(input, err)
	}
	if completed := objectValue(next.Get("completed")); completed != nil {
		return completed.Copy()
	}
	// Cancellation or dependency failure can finish a queued job before its
	// callback runs. Keep that canonical outcome under the same caller receipt.
	if next == nil {
		next = toolInvocationFrame(user, name, objectValue(request.Get("args")), selected.Copy().Merge(j.New("callId", key)))
	}
	next.Set("publicationJobId", job.Get("id"))
	reply := x.handler.retainToolReply(observing, next, fileReply(job.Get("result"), nil))
	if reply.Get("receiptPending") == true {
		return executionFailure(input, conversations.JobStorageUnavailable(stringValue(reply.Get("error"))))
	}
	return reply.Without("next", "delay")
}
