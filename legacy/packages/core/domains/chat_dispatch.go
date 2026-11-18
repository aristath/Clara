package domains

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (e *chatExposure) toolResults(command string, fields *j.Object) (any, error) {
	return e.h.jobCall(e.user, "toolContext", j.New("command", command, "directory", filepath.Join(e.h.root, "users", e.user, "chats"), "userId", e.user, "now", float64(time.Now().UnixMilli())).Merge(fields))
}

func (e *chatExposure) dispatch(name string, input *j.Object, callID string, owner *j.Object, recovery []any, budget float64) (any, error) {
	var allowed any = true
	var err error
	if name != "tools_list" {
		allowed, err = e.policy("authorize", j.New("name", name, "exposure", true))
		if err != nil {
			return nil, err
		}
	}
	value, err := conversations.Run(j.New("op", "workflow", "command", "split-execution", "args", input))
	if err != nil {
		return nil, err
	}
	split := objectValue(value)
	if split.Has("error") {
		return nil, errors.New(stringValue(split.Get("error")))
	}
	args, options := objectValue(objectValue(split.Get("value")).Get("args")), objectValue(objectValue(split.Get("value")).Get("options"))
	dependencies := values(options.Get("depends_on"))
	if name == "tools_list" {
		if len(dependencies) > 0 {
			return nil, errors.New("Discovery tools require an immediate wait result")
		}
		return e.discover(args)
	}
	if err := e.refresh(); err != nil {
		return nil, err
	}
	if e.binding(name) == nil {
		if err := e.connectTool(name); err != nil {
			return nil, err
		}
	}
	binding := e.binding(name)
	if allowed != true || binding == nil {
		return nil, fmt.Errorf("Unknown or unavailable tool %s", name)
	}
	args = objectValue(normalizeToolArguments(args, objectValue(objectValue(binding.Get("definition")).Get("function")).Get("parameters")))
	owner = owner.Copy().Merge(j.New("userId", e.user, "profile", e.scope.Get("profile")))
	for _, key := range []string{"parentJobId", "playbookRunId", "parentIteration"} {
		if value := e.toolContext.Get(key); value != nil {
			owner.Set(key, value)
		}
	}
	request := j.New("name", name, "args", args, "callId", callID, "owner", owner, "dependencies", dependencies)
	selected := e.toolContext.Copy().Merge(j.New("pathsPrepared", true, "profile", e.scope.Get("profile"), "permissionScope", e.scope, "modelFacing", true, "messageId", owner.Get("messageId")))
	if e.toolContext.Get("modelFacing") == false {
		selected.Set("modelFacing", false)
	}
	if binding.Has("selectedMcp") {
		selected.Set("selectedMcp", binding.Get("selectedMcp"))
	}
	acceptedJob := ""
	if len(recovery) > 0 && !immediateTool(name) {
		value, err := e.toolResults("reuse", j.New("ids", recovery, "sessionId", owner.Get("sessionId"), "name", name, "args", args))
		if err != nil {
			return nil, err
		}
		if accepted := objectValue(value); accepted != nil {
			data := objectValue(accepted.Get("data"))
			switch data.Get("status") {
			case "queued", "running", "pending":
				acceptedJob = stringValue(data.Get("job_id"))
			default:
				return accepted, nil
			}
		}
	}
	var x *executionRuntime
	for {
		x, err = e.execution(e.ctx)
		var result any
		if err == nil {
			result, err = e.dispatchRequest(x, request, selected, acceptedJob, budget)
		}
		if !chatToolRetry(x, err) || e.ctx.Err() != nil {
			return result, err
		}
		if err := executionPause(e.ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
}

// Foreground model lifetime is independent of the replaceable physical provider.
// Reattach to its current execution owner using the same canonical invocation.
func (e *chatExposure) execution(ctx context.Context) (*executionRuntime, error) {
	if err := ctx.Err(); err != nil {
		return nil, context.Cause(ctx)
	}
	return e.h.chatExecutionOwner(ctx, e.user, j.New())
}

func chatToolRetry(x *executionRuntime, err error) bool {
	var unavailable *conversations.JobStorageError
	return err != nil && (errors.As(err, &unavailable) || errors.Is(err, conversations.ErrJobDetached) || x != nil && x.host.ObservationContext().Err() != nil)
}

func (e *chatExposure) dispatchRequest(x *executionRuntime, request, selected *j.Object, acceptedJob string, budget float64) (any, error) {
	name := stringValue(request.Get("name"))
	if immediateTool(name) || selected.Get("modelFacing") == false {
		if len(values(request.Get("dependencies"))) > 0 {
			return nil, errors.New("This tool requires an immediate result without dependencies")
		}
		selected.Set("maxResultBytes", budget)
		fields := j.New("command", "invoke", "input", request, "toolContext", selected)
		// The shared execution owner retains the invocation and its cancellation
		// handle. Cancelling this chat stops observation and addresses that handle.
		cancelled := context.AfterFunc(e.ctx, func() {
			if errors.Is(context.Cause(e.ctx), conversations.ErrJobDetached) || errors.Is(context.Cause(e.ctx), conversations.ErrJobShutdown) {
				return
			}
			x.directInvocation(e.user, fields.Copy().Merge(j.New("command", "cancel-invoke")))
		})
		defer cancelled()
		finished := make(chan *j.Object, 1)
		go func() { finished <- x.directInvocation(e.user, fields) }()
		select {
		case reply := <-finished:
			value, err := toolInvocationResult(reply)
			if err != nil {
				return value, err
			}
			if value == nil {
				return nil, fmt.Errorf("Immediate tool %s is unavailable", name)
			}
			return value, nil
		case <-e.ctx.Done():
			return nil, context.Cause(e.ctx)
		}
	}
	return e.dispatchQueued(x, request, selected, acceptedJob)
}

func (e *chatExposure) dispatchQueued(x *executionRuntime, request, selected *j.Object, acceptedJob string) (any, error) {
	name := stringValue(request.Get("name"))
	profile, err := x.profile(e.user)
	if err != nil {
		return nil, err
	}
	if acceptedJob != "" {
		job, err := profile.Wait(e.ctx, acceptedJob)
		return chatJobResult(job), err
	}
	policies, err := e.h.executionPolicies()
	if err != nil {
		return nil, err
	}
	request.Set("resources", conversations.ExecutionResources(objectValue(policies.Get(name)), e.user))
	switch name {
	case "foreach", "repeat", "consult_magi", "spawn_clara_agent", "run_playbook", "propose_identity_edit", "generate_image", "edit_image":
		// These coordinators prepare the child context through their own owner.
		selected = nil
	}
	if err := x.registerToolContext(e.ctx, request, selected); err != nil {
		return nil, err
	}
	job, err := profile.Dispatch(e.ctx, request)
	return chatJobResult(job), err
}

func chatJobResult(job *j.Object) *j.Object {
	if result := objectValue(job.Get("result")); result != nil {
		return result.Copy()
	}
	return j.New("ok", false, "text", fmt.Sprintf("Tool job %s.", job.Get("status")))
}

func (e *chatExposure) acknowledge(name, callID string, owner *j.Object) error {
	if !immediateTool(name) && e.toolContext.Get("modelFacing") != false {
		return nil
	}
	if e.deferAcks {
		for _, value := range e.acknowledgements {
			if objectValue(value).Get("callId") == callID {
				return nil
			}
		}
		e.acknowledgements = append(e.acknowledgements, j.New("name", name, "callId", callID, "owner", owner))
		return nil
	}
	owner = owner.Copy().Merge(j.New("userId", e.user, "profile", e.scope.Get("profile")))
	for _, key := range []string{"parentJobId", "playbookRunId"} {
		if e.toolContext.Has(key) {
			owner.Set(key, e.toolContext.Get(key))
		}
	}
	for {
		x, err := e.execution(e.h.done)
		if err == nil {
			reply := x.directInvocation(e.user, j.New("command", "ack-invoke", "input", j.New("name", name, "callId", callID, "owner", owner)))
			if !reply.Has("error") {
				return nil
			}
			err = errors.New(stringValue(reply.Get("error")))
			if reply.Get("retryable") == true {
				err = conversations.JobStorageUnavailable(err.Error())
			}
		}
		if !chatToolRetry(x, err) {
			return err
		}
		if err := executionPause(e.h.done, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

func (e *chatExposure) flushAcknowledgements() error {
	e.deferAcks = false
	defer func() { e.deferAcks = true }()
	for _, value := range e.acknowledgements {
		entry := objectValue(value)
		if err := e.acknowledge(stringValue(entry.Get("name")), stringValue(entry.Get("callId")), objectValue(entry.Get("owner"))); err != nil {
			return err
		}
	}
	e.acknowledgements = nil
	return nil
}
