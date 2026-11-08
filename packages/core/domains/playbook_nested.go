package domains

import (
	"context"
	"errors"
	"fmt"
	"strings"

	conversations "github.com/aristath/go-conversations"
	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (s *playbookScript) nested(ctx context.Context, frame *j.Object, id string, inputs *j.Object) (string, error) {
	if _, err := s.a.exposure(ctx).policy("authorize", j.New("name", "run_playbook")); err != nil {
		return "", err
	}
	return s.a.nested(ctx, frame, id, inputs, "", s.emit)
}

func (a *playbookActions) nested(ctx context.Context, frame *j.Object, id string, inputs *j.Object, toolJobID string, emit func(*j.Object) error) (string, error) {
	h := a.p.x.handler
	if ctx.Err() != nil {
		return "", context.Cause(ctx)
	}
	parent := a.runID
	if parent == "" {
		return "", errors.New("Nested playbooks require a durable run and settings")
	}
	stack := values(a.request.Get("playbookStack"))
	if len(stack) == 0 {
		stack = []any{a.target.Get("id")}
	}
	value, err := h.playbookInterpret("nested-invocation", parent, frame.Get("semantic"), id, stack)
	if err != nil {
		return "", err
	}
	runID := stringValue(value)
	book, err := h.toolPlaybook(j.New(), id)
	if err != nil {
		return "", err
	}
	if book == nil {
		return "", fmt.Errorf("Playbook %s not found", j.Quote(id))
	}
	validation, err := h.playbookInterpret("lint", book)
	if err != nil {
		return "", err
	}
	if objectValue(validation).Get("ok") != true {
		messages := []string{}
		for _, value := range values(objectValue(validation).Get("errors")) {
			messages = append(messages, stringValue(value))
		}
		return "", errors.New(strings.Join(messages, "; "))
	}
	if _, err := a.exposure(ctx).policy("authorize-playbook", j.New("playbook", book)); err != nil {
		return "", err
	}
	inputs, err = playbooks.NormalizeInputs(inputs, "inputs")
	if err != nil {
		return "", err
	}
	if inputs == nil {
		inputs = j.New()
	}
	hash, err := h.playbookInterpret("hash", book)
	if err != nil {
		return "", err
	}
	childFrame := objectValue(frame.Get("nested"))
	if childFrame == nil {
		childFrame = j.New("domain", "playbook-execution", "user", a.p.user, "callId", stringValue(frame.Get("callId"))+":nested", "runId", runID)
		frame.Set("nested", childFrame)
		if err := a.p.x.retainInvocationFrame(a.p.x.host.ObservationContext(), a.p.user, frame); err != nil {
			return "", err
		}
	}
	childFrame, err = a.lookupExecutionFrame(childFrame)
	if err != nil {
		return "", err
	}
	p := &playbookPump{x: a.p.x, user: a.p.user, frame: childFrame}
	preparation := j.New("id", runID, "parentRunId", parent, "callId", frame.Get("semantic"), "playbookId", book.Get("id"),
		"playbookHash", hash, "reasoningEffort", a.route.Get("effectiveReasoningEffort"), "mode", "manual", "triggeringUserId", a.p.user, "runAsUserId", a.p.user,
		"title", book.Get("name"), "inputs", inputs, "permissionScope", a.scope.Without("settings"))
	if toolJobID != "" {
		preparation.Set("toolJobId", toolJobID)
	}
	rows, err := p.recordOnce("nested-prepare", playbookRecord("prepareNestedExecution", preparation))
	if err != nil {
		return "", err
	}
	if output := objectValue(rows[0]); output.Has("output") {
		return stringValue(output.Get("output")), nil
	}
	_, err = a.physical(ctx, frame, j.New("kind", "playbook-guard", "playbookId", book.Get("id"), "runId", runID, "title", book.Get("name")))
	if err != nil {
		status := "failed"
		if errors.Is(context.Cause(ctx), conversations.ErrJobShutdown) {
			status = "interrupted"
		}
		_, saveErr := p.record(playbookRecord("updatePlaybookRun", runID, j.New("status", status, "error", err.Error(), "completedAt", conversationTime(ctx).UnixMilli())))
		if saveErr != nil {
			return "", saveErr
		}
		return "", err
	}
	request := j.New("playbook", book, "settings", a.settings, "toolPermissionScope", a.scope, "initialOutputs", inputs, "reasoningEffort", a.route.Get("effectiveReasoningEffort"), "agentWorkOwned", true, "playbookStack", append(stack, id))
	for _, key := range []string{"parentJobId", "parentIteration"} {
		if a.toolContext.Has(key) {
			request.Set(key, a.toolContext.Get(key))
		}
	}
	if childFrame.Get("request") == nil {
		childFrame.Set("request", request)
		if err := p.retain(); err != nil {
			return "", err
		}
	}
	reply := h.registeredPlaybook(a.p.x.host.ObservationContext(), ctx, j.New("domain", "playbook-execution", "command", "run", "user", a.p.user,
		"executionHost", a.p.x.node, "callId", childFrame.Get("callId"), "runId", runID, "streamId", runID, "request", childFrame.Get("request")), func(event *j.Object) error {
		if event.Get("type") == "node:token" && emit != nil {
			return emit(event)
		}
		return nil
	})
	if failure := reply.Get("error"); failure != nil {
		if a.p.x.host.ObservationContext().Err() != nil {
			return "", conversations.ErrJobDetached
		}
		if reply.Get("retryable") == true {
			return "", conversations.JobStorageUnavailable(stringValue(failure))
		}
		return "", errors.New(stringValue(failure))
	}
	status := stringValue(reply.Get("result"))
	// The registered actor advanced its own restored frame. Continue from that
	// exact publication sequence rather than reusing the preparation snapshot.
	childFrame, err = a.lookupExecutionFrame(childFrame)
	if err != nil {
		return "", err
	}
	p.frame = childFrame
	rows, err = p.record(playbookRecord("getPlaybookRun", runID), playbookRecord("getPlaybookRunOutput", runID))
	if err != nil {
		return "", err
	}
	if status != "done" {
		if message := objectValue(rows[0]).Get("error"); message != nil {
			return "", errors.New(stringValue(message))
		}
		return "", fmt.Errorf("Nested playbook %s %s", j.Quote(id), status)
	}
	if rows[1] == nil {
		return "", fmt.Errorf("Nested playbook %s has no completed output", j.Quote(id))
	}
	return stringValue(objectValue(rows[1]).Get("output")), nil
}

// Native tools and JavaScript helpers share the registered nested-run owner.
// Only a tool without a canonical playbook parent uses the remaining M4.5 queue
// adapter. Its decision and result stay on the original tool continuation.
func (x *executionRuntime) nativeToolPlaybook(ctx context.Context, job, next, effect *j.Object, operation string) (*j.Object, error) {
	user := jobUser(job)
	id := stringValue(job.Get("id")) + ":playbook"
	if previous := next.Get("playbookAction"); previous != nil && previous != id {
		return nil, errors.New("Playbook action belongs to its original tool")
	}
	if !next.Has("playbookAction") {
		next.Set("playbookAction", id)
		if err := x.retainInvocationFrame(x.host.ObservationContext(), user, next); err != nil {
			return nil, err
		}
	}
	p := &playbookPump{x: x, user: user}
	a := &playbookActions{p: p, owner: objectValue(job.Get("owner"))}
	frame, err := a.lookupFrame(id, j.New("domain", "playbook-action", "user", user, "callId", id, "semantic", job.Get("id")))
	if err != nil {
		return nil, err
	}
	p.frame = frame
	if completed := objectValue(frame.Get("completed")); completed != nil {
		return completed, nil
	}
	parentID := a.owner.Get("playbookRunId")
	if parentID == nil {
		parentID = a.owner.Get("runId")
	}
	rows, err := p.recordOnce("tool-parent", playbookRecord("getPlaybookRun", parentID))
	if err != nil {
		return nil, err
	}
	var reply *j.Object
	if parent := objectValue(rows[0]); parent == nil {
		// The supervisor/queue remains a single legacy owner until M4.5.
		reply, err = x.waitProvider(ctx, job, operation, j.New("operation", "tool-effect", "job", job, "effect",
			j.New("kind", "playbook-run", "playbookId", effect.Get("playbookId"), "inputs", effect.Get("inputs"), "runId", job.Get("id"), "queue", true)))
	} else {
		a.runID = stringValue(parent.Get("id"))
		a.target = j.New("id", parent.Get("playbookId"))
		a.request = j.New("playbookStack", []any{parent.Get("playbookId")})
		a.settings, a.scope = objectValue(effect.Get("settings")), objectValue(effect.Get("scope"))
		a.route = j.New("effectiveReasoningEffort", nil)
		a.toolContext = objectValue(next.Get("context")).Copy().Merge(j.New("parentJobId", job.Get("id")))
		output, failure := a.nested(ctx, frame, stringValue(effect.Get("playbookId")), objectValue(effect.Get("inputs")), stringValue(job.Get("id")), nil)
		if failure != nil {
			var unavailable *conversations.JobStorageError
			if errors.Is(failure, conversations.ErrJobDetached) || errors.As(failure, &unavailable) {
				return nil, failure
			}
			problem := j.New("message", failure.Error())
			var unknown *conversations.JobOutcomeUnknown
			if errors.As(failure, &unknown) {
				problem.Set("outcomeUnknown", true)
			}
			reply = j.New("status", "done", "failure", problem)
		} else {
			reply = j.New("status", "done", "value", j.New("output", output))
		}
	}
	if err != nil {
		return nil, err
	}
	frame.Set("completed", reply)
	if err := p.retain(); err != nil {
		return nil, err
	}
	return reply, nil
}

func (a *playbookActions) lookupExecutionFrame(fallback *j.Object) (*j.Object, error) {
	value, err := a.p.x.handler.callback(a.p.x.host.ObservationContext(), "domainObservations", a.p.user, j.New("lookupCall", fallback.Get("callId")))
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	for _, value := range values(objectValue(value).Get("active")) {
		frame := objectValue(value)
		if frame.Get("callId") == fallback.Get("callId") {
			if frame.Get("domain") != "playbook-execution" || frame.Get("user") != a.p.user {
				return nil, errors.New("Nested continuation belongs to its original run")
			}
			for _, key := range []string{"runId", "executionHost", "streamId", "request"} {
				if fallback.Has(key) && frame.Has(key) && !j.DeepEqual(frame.Get(key), fallback.Get(key)) {
					return nil, errors.New("Playbook continuation belongs to its original invocation")
				}
			}
			return frame, nil
		}
	}
	return fallback, nil
}
