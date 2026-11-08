package domains

import (
	"context"
	"errors"
	"fmt"
	"time"

	conversations "github.com/aristath/go-conversations"
	instructions "github.com/aristath/go-instructions"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

type executionObservationKey struct{}

func (x *executionRuntime) registryContext(ctx context.Context) context.Context {
	return context.WithValue(ctx, executionObservationKey{}, x.host.ObservationContext())
}

// Registry publication survives user cancellation, but not replacement of this
// owner. WithoutCancel preserves this value through accepted-write callbacks.
func (x *executionRuntime) registryTool(ctx context.Context, job, args, fields *j.Object) *j.Object {
	return x.handler.InvokeTool(x.registryContext(ctx), jobUser(job), stringValue(job.Get("name")), args, fields)
}

func jobInvocation(job *j.Object) string {
	if job.Get("direct") == true {
		return stringValue(job.Get("callId"))
	}
	return stringValue(objectValue(job.Get("owner")).Get("runId")) + ":" + stringValue(job.Get("callId"))
}

func (x *executionRuntime) toolContinuation(ctx context.Context, job *j.Object) (*j.Object, error) {
	value, err := x.handler.callback(ctx, "domainObservations", jobUser(job), j.New("lookupCall", jobInvocation(job)))
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	for _, value := range values(objectValue(value).Get("active")) {
		call := objectValue(value)
		origin := objectValue(call.Get("toolInvocation"))
		if call.Get("callId") == jobInvocation(job) && origin.Get("user") == jobUser(job) && origin.Get("name") == job.Get("name") {
			return call, nil
		}
	}
	return nil, nil
}

func (x *executionRuntime) defaultToolContext(job *j.Object) (*j.Object, error) {
	user := jobUser(job)
	reply := x.handler.setting(user, "load", nil)
	if reply.Get("error") != nil {
		return nil, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
	}
	configured := objectValue(reply.Get("result"))
	levels, _ := settings.ReasoningOptions(configured)
	skills, err := x.handler.instruction(instructions.Request{Op: "list-skills"})
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	records := wireObject(map[string]any{"skills": skills})
	if records.Get("error") != nil {
		return nil, conversations.JobStorageUnavailable(stringValue(records.Get("error")))
	}
	owner := objectValue(job.Get("owner"))
	profile := stringValue(owner.Get("profile"))
	if profile == "" {
		profile = "chat"
	}
	return j.New("callId", jobInvocation(job), "invocationId", jobInvocation(job), "executionHost", x.node, "pathsPrepared", true,
		"executionCwd", x.handler.appRoot,
		"profile", profile, "sessionId", owner.Get("sessionId"), "messageId", owner.Get("messageId"),
		"parentJobId", job.Get("id"), "parentIteration", owner.Get("parentIteration"), "playbookRunId", owner.Get("playbookRunId"),
		"agentRunner", true, "skills", records.Get("skills"), "reasoningLevels", levels,
		"permissionScope", j.New("profile", profile, "sessionId", owner.Get("sessionId"), "settings", configured)), nil
}

// Drive the registry directly. It retains its exact continuation and accepted
// outcome in the existing live-host observations until canonical job settlement.
func (x *executionRuntime) invokeTool(ctx context.Context, job *j.Object) (any, error) {
	return x.invokePreparedTool(ctx, job, false)
}

func (x *executionRuntime) invokePreparedTool(ctx context.Context, job *j.Object, maintenance bool) (any, error) {
	reply, err := x.invokeToolReply(ctx, job, maintenance)
	if err != nil {
		return nil, err
	}
	value, err := toolInvocationResult(reply)
	if err != nil {
		return value, err
	}
	if value == nil {
		return nil, fmt.Errorf("Tool %s is no longer available", stringValue(job.Get("name")))
	}
	return value, nil
}

func (x *executionRuntime) invokeToolReply(ctx context.Context, job *j.Object, maintenance bool) (*j.Object, error) {
	publication, stop := context.WithCancel(x.host.ObservationContext())
	defer stop()
	unwatch := context.AfterFunc(ctx, func() {
		if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			stop()
		}
	})
	defer unwatch()
	var fields *j.Object
	var err error
	for fields == nil {
		next, observeErr := x.toolContinuation(publication, job)
		if publication.Err() != nil || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			return nil, conversations.ErrJobDetached
		}
		err = observeErr
		if err == nil {
			if next != nil {
				fields = j.New("callId", jobInvocation(job), "next", next, "dispatch", true)
			} else {
				if ctx.Err() != nil {
					return nil, context.Cause(ctx)
				}
				if maintenance {
					// Observing/stopping an already accepted external handle is not
					// a new model tool admission. Reuse the registry's exact MCP
					// binding and receipt without adding another execution grant.
					fields = j.New("callId", jobInvocation(job), "invocationId", jobInvocation(job), "executionHost", x.node, "executionCwd", x.handler.appRoot)
				} else {
					fields, err = x.defaultToolContext(job)
				}
				if err == nil {
					fields.Set("dispatch", true)
				}
			}
		}
		if err != nil {
			// Missing observations cannot become permission to replay or fail an
			// accepted action. Keep its identity while the listener/source repairs.
			if err := executionPause(publication, 250*time.Millisecond, nil); err != nil {
				return nil, conversations.ErrJobDetached
			}
		}
	}
	for {
		if publication.Err() != nil || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			return nil, conversations.ErrJobDetached
		}
		if held := objectValue(fields.Get("next")); held.Get("completed") == nil && objectValue(held.Get("context")).Get("callerPublication") == true {
			held = held.Copy()
			held.Set("context", objectValue(held.Get("context")).Copy().Merge(j.New("publicationJobId", job.Get("id"))))
			fields.Set("next", held)
		}
		if scope := objectValue(fields.Get("permissionScope")); scope != nil && objectValue(fields.Get("next")) == nil {
			// Metadata repair can outlive a permission edit. Keep the original
			// invocation, but authorize its first effect with current settings.
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			current := x.handler.setting(jobUser(job), "load", nil)
			if current.Get("error") != nil {
				if err := executionPause(publication, 250*time.Millisecond, nil); err != nil {
					return nil, conversations.ErrJobDetached
				}
				continue
			}
			fields.Set("permissionScope", scope.Copy().Merge(j.New("settings", current.Get("result"))))
		}
		observing := ctx
		if objectValue(fields.Get("next")).Get("completed") != nil {
			// Replaying a completed receipt performs no new action. A user
			// abort cannot discard an accepted result during local publication.
			observing = publication
		}
		reply := x.registryTool(observing, job, objectValue(job.Get("args")), fields)
		if publication.Err() != nil || errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			return nil, conversations.ErrJobDetached
		}
		next := objectValue(reply.Get("next"))
		if next != nil {
			fields.Set("next", next)
		}
		completed := objectValue(next.Get("completed"))
		publicationPending := reply.Get("receiptPending") == true
		if completed != nil && !publicationPending || next == nil && reply.Get("retryable") != true {
			if reply.Get("error") != nil {
				if maintenance && job.Get("name") == "mcp__sentinel__task_run_stop" && reply.Get("storage") != true && reply.Get("outcomeUnknown") != true && ctx.Err() == nil {
					if err := x.retireRejectedStop(publication, job, next); err != nil {
						return nil, conversations.JobStorageUnavailable(err.Error())
					}
				}
			}
			return reply, nil
		}
		if effect := objectValue(next.Get("effect")); effect != nil && !publicationPending {
			var result any
			var receipt *j.Object
			index, _ := j.Number(next.Get("effectIndex")).(float64)
			operation := fmt.Sprintf("tool-effect:%s:%g:%s", stringValue(effect.Get("kind")), index, jobInvocation(job))
			if effect.Get("kind") == "workflow" {
				result, err = x.startWorkflow(ctx, job)
			} else if effect.Get("kind") == "agent" {
				result, err = x.agentEffect(ctx, job, effect, operation)
			} else {
				observing := ctx
				if effect.Get("kind") == "json-error" || effect.Get("kind") == "presence-dates" {
					// Formatting an already accepted diagnostic performs no action.
					observing = publication
				}
				if effect.Get("kind") == "playbook-agent" {
					receipt, err = x.nativePlaybookAgent(observing, job, next, effect, operation)
				} else if effect.Get("kind") == "tool-playbook" {
					receipt, err = x.nativeToolPlaybook(observing, job, next, effect, operation)
					var unavailable *conversations.JobStorageError
					if errors.As(err, &unavailable) {
						if executionPause(publication, 250*time.Millisecond, nil) != nil {
							return nil, conversations.ErrJobDetached
						}
						continue
					}
				} else if effect.Get("kind") == "model-completion" {
					receipt, err = x.nativeToolModel(observing, next, effect, operation)
				} else {
					receipt, err = x.waitProvider(observing, job, operation, j.New("operation", "tool-effect", "job", job, "effect", effect))
				}
				if err == nil {
					result, err = providerOutcome(receipt)
				}
			}
			if errors.Is(err, conversations.ErrJobDetached) {
				return nil, err
			}
			outcome := j.New("result", result)
			if err != nil {
				outcome.Set("error", err.Error())
				var storage *conversations.JobStorageError
				var unknown *conversations.JobOutcomeUnknown
				outcome.Set("storage", errors.As(err, &storage))
				outcome.Set("outcomeUnknown", errors.As(err, &unknown))
				for _, field := range []string{"code", "errno", "timeout", "reason", "status", "body", "published"} {
					failure := objectValue(receipt.Get("failure"))
					if failure.Has(field) {
						outcome.Set(field, failure.Get(field))
					}
				}
			}
			fields.Set("outcome", outcome)
			continue
		}
		settling := next.Get("settling") == true
		if ctx.Err() != nil && completed == nil && !settling {
			return nil, context.Cause(ctx)
		}
		var delay time.Duration
		if ms, ok := j.Number(reply.Get("delay")).(float64); ok && ms > 0 {
			delay = time.Duration(ms * float64(time.Millisecond))
		} else if reply.Get("retryable") == true {
			delay = 250 * time.Millisecond
		}
		if delay == 0 {
			continue
		}
		waiting := ctx
		if completed != nil || settling {
			waiting = publication
		}
		if err := executionPause(waiting, delay, nil); err != nil {
			if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) || publication.Err() != nil {
				return nil, conversations.ErrJobDetached
			}
			return nil, context.Cause(ctx)
		}
	}
}

func (x *executionRuntime) acknowledgeTool(ctx context.Context, job *j.Object) (bool, error) {
	jobs := []*j.Object{}
	if job.Get("name") != "image_render" && job.Get("name") != "video_render" {
		jobs = append(jobs, job)
	}
	for _, value := range values(job.Get("external")) {
		external := objectValue(value)
		if external.Get("kind") == "sentinel_run" || external.Get("kind") == "sentinel_research" {
			jobs = append(jobs, externalToolJob(job, external, "poll"))
			if external.Get("kind") == "sentinel_run" && executionTerminal(job) {
				jobs = append(jobs, externalToolJob(job, external, "cancel"))
			}
		}
	}
	// A pending action can outlive an interrupted status observation. Keep all
	// its physical receipts until that continuation finishes after recovery;
	// retrying an acknowledgement cannot advance an unfinished invocation.
	continuations := map[string]*j.Object{}
	for _, observation := range jobs {
		next, err := x.toolContinuation(ctx, observation)
		if err != nil {
			return false, err
		}
		if !executionTerminal(job) && next != nil && next.Get("completed") == nil && next.Get("stage") != "registered" {
			return false, nil
		}
		continuations[jobInvocation(observation)] = next
	}
	for _, job := range jobs {
		if id := stringValue(continuations[jobInvocation(job)].Get("playbookAction")); id != "" {
			a := &playbookActions{p: &playbookPump{x: x, user: jobUser(job)}}
			frame, err := a.lookupFrame(id, nil)
			if err != nil {
				return false, err
			}
			if frame != nil {
				if err := a.releaseFrame(ctx, frame); err != nil {
					return false, err
				}
			}
		}
		if err := x.releasePlaybookAgent(ctx, jobUser(job), continuations[jobInvocation(job)]); err != nil {
			return false, err
		}
		reply := x.registryTool(ctx, job, nil, j.New("callId", jobInvocation(job), "acknowledged", true))
		if reply.Get("acknowledged") != true && reply.Get("error") != nil {
			return false, conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
		}
	}
	return true, nil
}

// Freeze selected model/tool context before the canonical job becomes runnable.
// The registry's existing held receipt owns it; no job-format field or second
// registration table is needed.
func (x *executionRuntime) registerToolContext(ctx context.Context, input, selected *j.Object) error {
	if selected == nil {
		return nil
	}
	fields := selected.Copy().Merge(j.New("callId", jobInvocation(input), "invocationId", jobInvocation(input), "executionHost", x.node, "prepareOnly", true))
	if input.Get("direct") == true && selected.Has("invocationId") {
		fields.Set("invocationId", selected.Get("invocationId"))
	}
	reply := x.registryTool(ctx, input, objectValue(input.Get("args")), fields)
	if objectValue(reply.Get("next")) != nil && reply.Get("receiptPending") != true {
		return nil
	}
	if reply.Get("error") != nil {
		if reply.Get("retryable") == true || reply.Get("receiptPending") == true || reply.Get("storage") == true {
			return conversations.JobStorageUnavailable(stringValue(reply.Get("error")))
		}
		return errors.New(stringValue(reply.Get("error")))
	}
	return conversations.JobStorageUnavailable("Selected tool context has not been retained")
}
