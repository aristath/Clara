package conversations

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobHostPollDeadlineDoesNotReplayAcceptedWork(t *testing.T) {
	var polls, executions atomic.Int32
	host, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return nil, errors.New("must not execute accepted work")
		},
		Poll: func(context.Context, *Object) (*Object, error) {
			if polls.Add(1) == 1 {
				return nil, nil
			}
			return New("ok", true, "text", "Existing work finished"), nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("pending"))
	id := str(job.Get("id"))
	if _, err := profile.call("claim", id); err != nil {
		t.Fatal(err)
	}
	if _, err := profile.call("pending", id, []any{New("kind", "workflow", "id", id)}, New("ok", true, "text", "Accepted")); err != nil {
		t.Fatal(err)
	}
	before := time.Now().UnixMilli()
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for {
		host.mu.Lock()
		due, active := profile.polls[id], profile.active[id] != nil
		host.mu.Unlock()
		if due != 0 && !active {
			if due < float64(before+1000) || due > float64(time.Now().UnixMilli()+1000) {
				t.Fatal("poll delay changed", due, before)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("first observation did not defer its next poll")
		}
		time.Sleep(time.Millisecond)
	}
	for range 3 {
		if err := profile.Tick(); err != nil {
			t.Fatal(err)
		}
	}
	if polls.Load() != 1 {
		t.Fatal("observed provider before its deadline", polls.Load())
	}
	// Advance only this job's retained deadline; production continues using its live clock.
	host.mu.Lock()
	profile.polls[id] = float64(time.Now().UnixMilli() - 1)
	host.mu.Unlock()
	result := awaitExecution(t, profile, id)
	if result.Get("status") != "succeeded" || obj(result.Get("result")).Get("text") != "Existing work finished" || polls.Load() != 2 || executions.Load() != 0 {
		t.Fatal("polling repeated accepted execution", string(Encode(result)), polls.Load(), executions.Load())
	}
}

func TestJobHostColdRecoveryResumesOnlyUnstartedOrResumableWork(t *testing.T) {
	old, previous := executionFixture(t, JobEffects{}, 1)
	queued := enqueueExecution(t, previous, executionInput("queued").Merge(New("args", New("value", 1))))
	interrupted := enqueueExecution(t, previous, executionInput("interrupted"))
	coordinator := enqueueExecution(t, previous, executionInput("coordinator").Merge(New("name", "run_playbook")))
	for _, job := range []*Object{interrupted, coordinator} {
		if _, err := previous.call("claim", job.Get("id")); err != nil {
			t.Fatal(err)
		}
	}
	checkpoint := old.owner.Checkpoint()
	if err := old.Detach(context.Background()); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, previous.root, "close")
	var executions atomic.Int32
	owner := &Owner{}
	owner.Observe(checkpoint)
	recovered := NewJobHost(owner, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", "resumed"), nil
	}}, old.facts, 1)
	t.Cleanup(func() { _ = recovered.Stop(context.Background()) })
	profile, err := recovered.Profile(previous.user, previous.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	for _, original := range []*Object{queued, coordinator} {
		result := awaitExecution(t, profile, str(original.Get("id")))
		if result.Get("status") != "succeeded" || !j.DeepEqual(result.Get("args"), original.Get("args")) || result.Get("callId") != original.Get("callId") {
			t.Fatal("cold recovery changed original admission", string(Encode(result)))
		}
	}
	unknown, err := profile.call("get", interrupted.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	failures, err := profile.call("failures")
	if err != nil {
		t.Fatal(err)
	}
	if obj(unknown).Get("status") != "unknown" || executions.Load() != 2 || len(arr(failures)) != 1 || obj(arr(failures)[0]).Get("jobId") != interrupted.Get("id") {
		t.Fatal("cold recovery replayed a possibly accepted mutation", string(Encode(unknown)), string(Encode(failures)), executions.Load())
	}
}

func TestJobHostFailureDeliveryKeepsOneCanonicalFailure(t *testing.T) {
	var executions, deliveries atomic.Int32
	raw := New("ok", false, "text", "rejected", "data", New("partialSuccess", true))
	deliveryError := errors.New("attachment storage unavailable")
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) { executions.Add(1); return raw, nil },
		Deliver: func(context.Context, *Object) (bool, error) {
			if deliveries.Add(1) == 1 {
				return false, deliveryError
			}
			return true, nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("failure"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(job.Get("id")), "failed")
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := profile.Tick()
		if err != nil && !errors.Is(err, deliveryError) {
			t.Fatal(err)
		}
		rows, err := profile.call("undelivered")
		if err != nil {
			t.Fatal(err)
		}
		if len(arr(rows)) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("failure delivery did not recover")
		}
		time.Sleep(time.Millisecond)
	}
	result, err := profile.call("getResult", job.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	failures, err := profile.call("failures")
	if err != nil {
		t.Fatal(err)
	}
	if executions.Load() != 1 || deliveries.Load() != 2 || len(arr(failures)) != 1 || !j.DeepEqual(result, raw) {
		t.Fatal("delivery duplicated or lost accepted failure", string(Encode(result)), string(Encode(failures)), executions.Load(), deliveries.Load())
	}
	claimed, err := profile.call("claimFailures", "chat", "continuation")
	if err != nil {
		t.Fatal(err)
	}
	duplicate, err := profile.call("claimFailures", "chat", "duplicate")
	if err != nil {
		t.Fatal(err)
	}
	if len(arr(claimed)) != 1 || len(arr(duplicate)) != 0 {
		t.Fatal("failure could be claimed twice", string(Encode(claimed)), string(Encode(duplicate)))
	}
	if _, err := profile.call("ackFailures", []any{obj(arr(claimed)[0]).Get("id")}, "continuation"); err != nil {
		t.Fatal(err)
	}
	if _, err := profile.call("recoverFailures"); err != nil {
		t.Fatal(err)
	}
	failures, err = profile.call("failures")
	if err != nil || len(arr(failures)) != 0 {
		t.Fatal("acknowledged failure resurfaced", string(Encode(failures)), err)
	}
}

func TestJobHostDoesNotReadRetiredOrAdmissionBlockedPayloads(t *testing.T) {
	var executions atomic.Int32
	host, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", "Child finished"), nil
	}}, 1)
	host.initializing = true
	history := enqueueExecution(t, profile, executionInput("history"))
	if _, err := profile.call("finish", history.Get("id"), "succeeded", New("ok", true, "text", "Historical result")); err != nil {
		t.Fatal(err)
	}
	row, err := profile.call("files.get", history.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	record := obj(row)
	record.Set("revision", num(record.Get("revision"))+1)
	record.Set("deliveredAt", float64(time.Now().UnixMilli()))
	if _, err := profile.call("files.commit", record); err != nil {
		t.Fatal(err)
	}
	held := enqueueExecution(t, profile, executionInput("held").Merge(New("resources", []any{"initializing:fixture"})))
	directory := filepath.Join(filepath.Dir(profile.root), "chats")
	saved, err := Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(saved.Get("chat"))
	for _, job := range []*Object{history, held} {
		payloads := obj(obj(obj(chat.Get("actions")).Get(str(job.Get("id")))).Get("payloads"))
		payloads.Del("args.json")
		payloads.Del("result.json")
	}
	if _, err := Write(directory, chat, false, "", str(saved.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	child := enqueueExecution(t, profile, executionInput("child").Merge(New("dependencies", []any{history.Get("id")})))
	result := awaitExecution(t, profile, str(child.Get("id")))
	metadata, err := profile.call("getMetadata", held.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	if executions.Load() != 1 || obj(result.Get("result")).Get("text") != "Child finished" || obj(metadata).Get("status") != "queued" {
		t.Fatal("historical or blocked payload damaged healthy execution", string(Encode(result)), string(Encode(metadata)), executions.Load())
	}
	ctx, stop := context.WithTimeout(context.Background(), time.Second)
	defer stop()
	if err := host.Stop(ctx); err != nil {
		t.Fatal("shutdown hydrated unavailable payloads", err)
	}
}

func TestJobHostCancellationWaitsForItsAlreadyRunningPoll(t *testing.T) {
	started, held := make(chan struct{}, 1), make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	var polls, executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return nil, errors.New("must not replay")
		},
		Cancel: func(context.Context, *Object) error { return nil },
		Poll: func(context.Context, *Object) (*Object, error) {
			polls.Add(1)
			started <- struct{}{}
			<-held
			return New("ok", false, "text", "Stopped", "data", New("command", New("status", "cancelled"))), nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("pending"))
	id := str(job.Get("id"))
	if _, err := profile.call("claim", id); err != nil {
		t.Fatal(err)
	}
	if _, err := profile.call("pending", id, []any{New("kind", "sentinel_run", "id", "external")}, New("ok", true, "text", "Accepted")); err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	stopped := make(chan *Object, 1)
	failed := make(chan error, 1)
	go func() {
		result, err := profile.Cancel(context.Background(), id)
		if err != nil {
			failed <- err
		} else {
			stopped <- result
		}
	}()
	deadline := time.Now().Add(time.Second)
	for {
		row, err := profile.call("getMetadata", id)
		if err != nil {
			t.Fatal(err)
		}
		if obj(row).Get("cancelRequested") == true {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cancellation intent not retained")
		}
		time.Sleep(time.Millisecond)
	}
	release()
	select {
	case result := <-stopped:
		if result.Get("status") != "cancelled" {
			t.Fatal("intentional stop became failure", string(Encode(result)))
		}
	case err := <-failed:
		t.Fatal(err)
	case <-time.After(2 * time.Second):
		t.Fatal("active poll never settled")
	}
	failures, err := profile.call("failures")
	if err != nil || len(arr(failures)) != 0 || polls.Load() != 1 || executions.Load() != 0 {
		t.Fatal("stop re-polled or woke a failure continuation", string(Encode(failures)), polls.Load(), executions.Load(), err)
	}
}

func TestJobHostRestoresCancellationIntentFromItsOriginalLedger(t *testing.T) {
	old, previous := executionFixture(t, JobEffects{}, 1)
	job := enqueueExecution(t, previous, executionInput("pending-cancel"))
	id := str(job.Get("id"))
	if _, err := previous.call("claim", id); err != nil {
		t.Fatal(err)
	}
	if _, err := previous.call("pending", id, []any{New("kind", "sentinel_run", "id", "external")}, New("ok", true, "text", "Pending")); err != nil {
		t.Fatal(err)
	}
	if _, err := previous.call("requestCancellation", id); err != nil {
		t.Fatal(err)
	}
	checkpoint := old.owner.Checkpoint()
	if err := old.Detach(context.Background()); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, previous.root, "close")
	var executions, cancellations, abandonedObservers atomic.Int32
	owner := &Owner{}
	owner.Observe(checkpoint)
	host := NewJobHost(owner, JobEffects{
		Adopt: func(context.Context, *Object) (bool, error) { return true, nil },
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return nil, errors.New("must not repeat accepted work")
		},
		Cancel: func(ctx context.Context, current *Object) error {
			if ctx.Err() != nil {
				abandonedObservers.Add(1)
				return context.Cause(ctx)
			}
			if !j.DeepEqual(current.Get("external"), []any{New("kind", "sentinel_run", "id", "external")}) {
				return errors.New("lost original cancellation target")
			}
			cancellations.Add(1)
			return nil
		},
		Poll: func(ctx context.Context, _ *Object) (*Object, error) {
			if ctx.Err() != nil {
				abandonedObservers.Add(1)
				return nil, context.Cause(ctx)
			}
			return New("ok", false, "text", "Cancelled", "data", New("command", New("status", "cancelled"))), nil
		},
	}, old.facts, 1)
	t.Cleanup(func() { _ = host.Stop(context.Background()) })
	profile, err := host.Profile(previous.user, previous.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	result := awaitExecution(t, profile, id)
	failures, err := profile.call("failures")
	if err != nil || result.Get("status") != "cancelled" || cancellations.Load() != 1 || executions.Load() != 0 || abandonedObservers.Load() != 0 || len(arr(failures)) != 0 {
		t.Fatal("cold recovery forgot intentional cancellation", string(Encode(result)), string(Encode(failures)), cancellations.Load(), executions.Load(), abandonedObservers.Load(), err)
	}
}

func TestJobHostTracksAnAcceptedDeviceFailureInsteadOfItsSuccessfulEnqueue(t *testing.T) {
	var executions, polls atomic.Int32
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "queued", "data", New("items", []any{New("id", "command-1")})), nil
		},
		Poll: func(_ context.Context, job *Object) (*Object, error) {
			polls.Add(1)
			if !j.DeepEqual(job.Get("external"), []any{New("kind", "sentinel_run", "id", "command-1")}) {
				return nil, errors.New("lost accepted handle")
			}
			return New("ok", false, "text", "phone command expired"), nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("device").Merge(New("name", "mcp__sentinel__task_runs_enqueue")))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(job.Get("id")), "failed")
	failures, err := profile.call("failures")
	if err != nil || len(arr(failures)) != 1 || polls.Load() != 1 || executions.Load() != 1 {
		t.Fatal("accepted enqueue was treated as completion", string(Encode(failures)), polls.Load(), executions.Load(), err)
	}
}

func TestJobHostQueuedCancellationDoesNotRunTheCallback(t *testing.T) {
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", "must not execute"), nil
	}}, 1)
	job := enqueueExecution(t, profile, executionInput("queued-cancel"))
	result, err := profile.Cancel(context.Background(), str(job.Get("id")))
	if err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	failures, err := profile.call("failures")
	if err != nil || result.Get("status") != "cancelled" || executions.Load() != 0 || len(arr(failures)) != 0 {
		t.Fatal("queued cancellation invoked work or a failure continuation", string(Encode(result)), executions.Load(), string(Encode(failures)), err)
	}
}

func TestJobHostSerializesASharedResourceWhileIndependentWorkContinues(t *testing.T) {
	held := make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	var mu sync.Mutex
	calls := []any{}
	_, profile := executionFixture(t, JobEffects{Execute: func(_ context.Context, job *Object) (any, error) {
		mu.Lock()
		calls = append(calls, job.Get("callId"))
		mu.Unlock()
		if job.Get("callId") == "first" {
			<-held
		}
		return New("ok", true, "text", "done"), nil
	}}, 8)
	first := enqueueExecution(t, profile, executionInput("first").Merge(New("resources", []any{"host:firefox"})))
	second := enqueueExecution(t, profile, executionInput("second").Merge(New("resources", []any{"host:firefox"})))
	independent := enqueueExecution(t, profile, executionInput("other"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	_ = awaitExecution(t, profile, str(independent.Get("id")))
	mu.Lock()
	started := append([]any{}, calls...)
	mu.Unlock()
	row, err := profile.call("getMetadata", second.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	if !j.DeepEqual(started, []any{"first", "other"}) || obj(row).Get("status") != "queued" {
		t.Fatal("shared resource exclusion or independent queue order changed", string(Encode(started)), string(Encode(row)))
	}
	release()
	for _, job := range []*Object{first, second} {
		if awaitExecution(t, profile, str(job.Get("id"))).Get("status") != "succeeded" {
			t.Fatal("queued resource action did not finish")
		}
	}
	mu.Lock()
	finished := append([]any{}, calls...)
	mu.Unlock()
	if !j.DeepEqual(finished, []any{"first", "other", "second"}) {
		t.Fatal("resource action was repeated or reordered", string(Encode(finished)))
	}
}
