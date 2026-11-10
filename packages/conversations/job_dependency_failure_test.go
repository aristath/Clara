package conversations

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
)

func TestJobHostFailsAChildRequiringItsWaitingAncestorsResource(t *testing.T) {
	var profile *JobExecutor
	var executions atomic.Int32
	_, profile = executionFixture(t, JobEffects{Execute: func(ctx context.Context, parent *Object) (any, error) {
		executions.Add(1)
		if parent.Get("callId") != "coordinator" {
			return nil, errors.New("child must not execute")
		}
		input := executionInput("child").Merge(New("resources", []any{"identity"}))
		input.Set("owner", obj(input.Get("owner")).Copy().Merge(New("parentJobId", parent.Get("id"))))
		child, err := profile.Enqueue(input)
		if err != nil {
			return nil, err
		}
		result, err := profile.Wait(ctx, str(child.Get("id")))
		if err != nil {
			return nil, err
		}
		return result.Get("result"), nil
	}}, 1)
	parent := enqueueExecution(t, profile, executionInput("coordinator").Merge(New("name", "run_playbook", "resources", []any{"identity"})))
	completed := awaitExecution(t, profile, str(parent.Get("id")))
	if executions.Load() != 1 || truth(obj(completed.Get("result")).Get("ok")) || !strings.Contains(str(obj(completed.Get("result")).Get("text")), "deadlock") {
		t.Fatal("waiting parent deadlocked or child ran", string(Encode(completed)), executions.Load())
	}
}

func TestJobHostFailedPrerequisiteDoesNotExecuteADependentMutation(t *testing.T) {
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", false, "text", "generation failed"), nil
	}}, 8)
	source := enqueueExecution(t, profile, executionInput("source"))
	child := enqueueExecution(t, profile, executionInput("child").Merge(New("dependencies", []any{source.Get("id")})))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(child.Get("id")), "failed")
	// Before the foreground consumes either result, both failures are durable.
	failures, err := profile.call("failures")
	if err != nil || len(arr(failures)) != 2 {
		t.Fatal("lost a dependency failure", string(Encode(failures)), err)
	}
	completed := awaitExecution(t, profile, str(child.Get("id")))
	// Public waits acknowledge the consumed failure, as the preceding TS service did.
	failures, err = profile.call("failures")
	if err != nil || executions.Load() != 1 || !strings.Contains(str(obj(completed.Get("result")).Get("text")), "not executed") || len(arr(failures)) != 1 {
		t.Fatal("failed prerequisite lost either failure or executed its dependent", string(Encode(completed)), string(Encode(failures)), executions.Load(), err)
	}
	if _, err := profile.Enqueue(executionInput("foreign").Merge(New("dependencies", []any{"another-users-job"}))); err == nil || !strings.Contains(err.Error(), "Unknown prerequisite") {
		t.Fatal("accepted a foreign prerequisite", err)
	}
}

func TestJobHostCancellationPreservesTheObservedExternalOutcome(t *testing.T) {
	for _, status := range []string{"cancelled", "failed", "succeeded"} {
		t.Run(status, func(t *testing.T) {
			var executions, cancellations, polls atomic.Int32
			_, profile := executionFixture(t, JobEffects{
				Execute: func(context.Context, *Object) (any, error) {
					executions.Add(1)
					return nil, errors.New("must not repeat accepted work")
				},
				Cancel: func(context.Context, *Object) error { cancellations.Add(1); return nil },
				Poll: func(context.Context, *Object) (*Object, error) {
					polls.Add(1)
					return New("ok", status == "succeeded", "text", "Original provider outcome", "data", New("command", New("status", status))), nil
				},
			}, 1)
			job := enqueueExecution(t, profile, executionInput("accepted"))
			if _, err := profile.call("claim", job.Get("id")); err != nil {
				t.Fatal(err)
			}
			if _, err := profile.call("pending", job.Get("id"), []any{New("kind", "sentinel_run", "id", "original-handle")}, New("ok", true, "text", "Accepted")); err != nil {
				t.Fatal(err)
			}
			completed, err := profile.Cancel(context.Background(), str(job.Get("id")))
			failures, failureErr := profile.call("failures")
			wantFailures := 0
			if status == "failed" {
				wantFailures = 1
			}
			if err != nil || failureErr != nil || completed.Get("status") != status || executions.Load() != 0 || cancellations.Load() != 1 || polls.Load() != 1 || len(arr(failures)) != wantFailures {
				t.Fatal("cancellation replaced the provider's actual outcome", string(Encode(completed)), string(Encode(failures)), executions.Load(), cancellations.Load(), polls.Load(), err, failureErr)
			}
		})
	}
}
