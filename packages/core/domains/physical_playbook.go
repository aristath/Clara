package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"time"

	conversations "github.com/aristath/go-conversations"
	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

type playbookWaitAbort struct{ cause error }

func (e *playbookWaitAbort) Error() string { return "The operation was aborted" }
func (e *playbookWaitAbort) Unwrap() error { return e.cause }

func physicalPlaybookFailure(err error) *j.Object {
	reply := physicalFailure(err)
	var aborted *playbookWaitAbort
	if errors.As(err, &aborted) {
		objectValue(reply.Get("failure")).Set("code", "ABORT_ERR")
	}
	return reply
}

// Only the native application admits/cancels a run. Retrying its observation
// keeps the same continuation and canonical run identity after a lost reply.
func (p *ExecutionProvider) playbookCommand(user string, input *j.Object) (*j.Object, error) {
	if p.effect == nil {
		return nil, errors.New("Native playbook application is unavailable")
	}
	warned := false
	for {
		value, err := p.effect(context.Background(), "executionPlaybook", user, input)
		if err == nil {
			reply := objectValue(value)
			if next := objectValue(reply.Get("next")); next != nil {
				input = next
			} else if reply.Get("error") != nil {
				return nil, invocationFailure(reply.Copy().Merge(j.New("message", reply.Get("error"))))
			} else if reply.Has("result") {
				return objectValue(reply.Get("result")), nil
			}
		}
		// The physical call retains the original request until Core returns.
		// A disconnected observer is not permission to re-admit another run.
		if !warned {
			log.Printf("Playbook %s observation retained until Core recovers: %v", stringValue(input.Get("command")), err)
			warned = true
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func (p *ExecutionProvider) runPlaybook(ctx context.Context, user string, input *j.Object, call *physicalCall) *j.Object {
	if ctx.Err() != nil {
		return physicalFailure(context.Cause(ctx))
	}
	job, effect := objectValue(input.Get("job")), objectValue(input.Get("effect"))
	id := effect.Get("runId")
	if id == nil {
		id = job.Get("id")
	}
	body := j.New()
	for _, key := range []string{"inputs", "reasoning_effort"} {
		if effect.Has(key) {
			body.Set(key, effect.Get(key))
		}
	}
	request := j.New("playbookId", effect.Get("playbookId"), "runId", id, "triggeringUserId", user, "body", body, "queue", effect.Get("queue"))
	base := p.id + ":" + call.id
	accepted, err := p.playbookCommand(user, j.New("domain", "playbook-application", "command", "start", "callId", base+":admit", "user", user, "request", request))
	if err != nil {
		return physicalFailure(err)
	}
	id = accepted.Get("playbookRunId")
	value, err := p.readRun(ctx, stringValue(id), math.Inf(1))
	if ctx.Err() != nil && !errors.Is(context.Cause(ctx), conversations.ErrJobShutdown) {
		// Cancellation addresses the accepted run, even when its admission reply
		// was lost. Shutdown only detaches this waiter, as in the predecessor.
		_, cancelErr := p.playbookCommand(user, j.New("domain", "playbook-application", "command", "cancel", "callId", base+":cancel", "user", user,
			"request", j.New("playbookId", effect.Get("playbookId"), "runId", id)))
		if cancelErr != nil {
			return physicalFailure(cancelErr)
		}
	}
	if err != nil {
		return physicalPlaybookFailure(err)
	}
	// Terminal publication precedes the supervisor's final admission release.
	// A completed manual invocation must allow its caller to start the next run,
	// while leaving the guard authoritative until cleanup actually finishes.
	for {
		p.mu.Lock()
		active := objectValue(playbooks.RunGuard(p.guard, j.New("op", "get", "playbookId", effect.Get("playbookId"))).Get("active"))
		p.mu.Unlock()
		if active.Get("runId") != id {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return j.New("value", value)
}

func terminalPlaybookRecord(run *j.Object) bool {
	return containsString([]string{"succeeded", "failed", "cancelled", "interrupted"}, stringValue(run.Get("status")))
}

// Reading observes the sole canonical writer; cancellation cannot undo a proven
// terminal save. Waiting owns neither the run nor its physical resource leases.
func (p *ExecutionProvider) readRun(ctx context.Context, id string, seconds float64) (*j.Object, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	started := float64(time.Now().UnixMilli())
	deadline := started + seconds*1000
	for {
		value, err := p.runtime.Read("getPlaybookRun", id)
		if err != nil {
			return nil, err
		}
		run := objectValue(value)
		if run == nil {
			return nil, fmt.Errorf("Playbook run \"%s\" not found", id)
		}
		now := float64(time.Now().UnixMilli())
		if terminalPlaybookRecord(run) || !(now < deadline) {
			output, err := p.runtime.Read("getPlaybookRunOutput", id)
			if err != nil {
				return nil, err
			}
			return j.New("run", run, "output", output, "waitedMs", now-started), nil
		}
		if ctx.Err() != nil {
			return nil, &playbookWaitAbort{cause: context.Cause(ctx)}
		}
		timer := time.NewTimer(time.Duration(math.Min(1000, math.Max(1, deadline-now))) * time.Millisecond)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			// Reload first: the save may have completed concurrently with abort.
		}
	}
}
