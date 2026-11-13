package conversations

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobHostCancellationKeepsPreviouslyAcceptedPartialOutput(t *testing.T) {
	_, profile := executionFixture(t, JobEffects{}, 1)
	job := enqueueExecution(t, profile, executionInput("accepted-partial"))
	accepted := New("ok", true, "text", "Already saved output", "data", New("original", "accepted"), "attachments", []any{New("assetId", "saved")})
	if _, err := profile.call("claim", job.Get("id")); err != nil {
		t.Fatal(err)
	}
	if saved, err := profile.call("pending", job.Get("id"), []any{}, accepted); err != nil || saved != true {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	result, err := profile.Cancel(ctx, str(job.Get("id")))
	expected := accepted.Copy().Merge(New("ok", false, "data", New("original", "accepted", "cancelled", true)))
	if err != nil || result.Get("status") != "cancelled" || !j.DeepEqual(result.Get("result"), expected) {
		t.Fatal("cancellation discarded previously accepted partial output", result, err)
	}
	stored, err := profile.call("getResult", job.Get("id"))
	if err != nil || !j.DeepEqual(stored, expected) {
		t.Fatal("cancelled partial output was not retained canonically", stored, err)
	}
}

func TestJobHostCancelsHandlesReturnedAfterCancellationStarted(t *testing.T) {
	for _, kind := range []string{"sentinel_run", "video"} {
		t.Run(kind, func(t *testing.T) {
			started, aborted, held := make(chan struct{}, 1), make(chan struct{}, 1), make(chan struct{})
			release := sync.OnceFunc(func() { close(held) })
			var cancellations sync.Mutex
			cancelledHandles := []any{}
			var executions atomic.Int32
			name := "video_render"
			data := New("video_job_id", "late-handle")
			if kind == "sentinel_run" {
				name = "mcp__sentinel__task_runs_enqueue"
				data = New("items", []any{New("id", "late-handle")})
			}
			_, profile := executionFixture(t, JobEffects{
				Execute: func(ctx context.Context, _ *Object) (any, error) {
					executions.Add(1)
					started <- struct{}{}
					<-ctx.Done()
					aborted <- struct{}{}
					<-held
					return New("ok", true, "text", "Accepted", "data", data), nil
				},
				Cancel: func(_ context.Context, job *Object) error {
					cancellations.Lock()
					cancelledHandles = append(cancelledHandles, job.Get("external"))
					cancellations.Unlock()
					return nil
				},
				Poll: func(context.Context, *Object) (*Object, error) {
					return New("ok", false, "text", "Stopped", "data", New("command", New("status", "cancelled"))), nil
				},
			}, 1)
			t.Cleanup(release)
			job := enqueueExecution(t, profile, executionInput("late-handle").Merge(New("name", name)))
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			executionStarted(t, started)
			ctx, stop := context.WithTimeout(context.Background(), 3*time.Second)
			defer stop()
			completed, failed := make(chan *Object, 1), make(chan error, 1)
			go func() {
				result, err := profile.Cancel(ctx, str(job.Get("id")))
				if err != nil {
					failed <- err
				} else {
					completed <- result
				}
			}()
			executionStarted(t, aborted)
			release()
			select {
			case result := <-completed:
				if result.Get("status") != "cancelled" || executions.Load() != 1 {
					t.Fatal("late provider outcome was lost or repeated", string(Encode(result)), executions.Load())
				}
			case err := <-failed:
				t.Fatal(err)
			case <-ctx.Done():
				t.Fatal("late provider handle was not settled")
			}
			cancellations.Lock()
			targets := append([]any{}, cancelledHandles...)
			cancellations.Unlock()
			if len(targets) == 0 {
				t.Fatal("accepted handle escaped cancellation")
			}
			for _, handles := range targets {
				if !j.DeepEqual(handles, []any{New("kind", kind, "id", "late-handle")}) {
					t.Fatal("cancelled another provider's handle", string(Encode(handles)))
				}
			}
			if failures, err := profile.call("failures"); err != nil || len(arr(failures)) != 0 {
				t.Fatal("intentional cancellation created a failure continuation", string(Encode(failures)), err)
			}
		})
	}
}

func TestJobHostNeverExecutesATerminalRecordFromAStalePlan(t *testing.T) {
	for _, status := range []string{"succeeded", "failed", "cancelled", "unknown"} {
		t.Run(status, func(t *testing.T) {
			var executions atomic.Int32
			_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
				executions.Add(1)
				return New("ok", true, "text", "Must not run"), nil
			}}, 1)
			job := enqueueExecution(t, profile, executionInput("settled-before-dispatch"))
			raw := New("ok", status == "succeeded", "text", "Original accepted outcome")
			value, err := profile.call("finish", job.Get("id"), status, raw)
			if err != nil {
				t.Fatal(err)
			}
			// Admission can succeed just before a concurrent cancellation or
			// completion. Dispatch then reads this newer canonical terminal row.
			profile.run(context.Background(), obj(value), false)
			current, err := profile.call("get", job.Get("id"))
			if err != nil || executions.Load() != 0 || obj(current).Get("status") != status || !j.DeepEqual(obj(current).Get("result"), raw) {
				t.Fatal("stale dispatch changed accepted work", string(Encode(current)), executions.Load(), err)
			}
		})
	}
}

func TestJobHostRestoredCancellationDefersAFailedObservation(t *testing.T) {
	var polls atomic.Int32
	host, profile := executionFixture(t, JobEffects{
		Adopt:  func(context.Context, *Object) (bool, error) { return true, nil },
		Cancel: func(context.Context, *Object) error { return nil },
		Poll: func(ctx context.Context, _ *Object) (*Object, error) {
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			if polls.Add(1) == 1 {
				return nil, jobStorage("Local publication needs repair")
			}
			return New("ok", false, "text", "Cancelled", "data", New("command", New("status", "cancelled"))), nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("cancelled-observer"))
	id := str(job.Get("id"))
	for _, step := range []struct {
		method string
		args   []any
	}{
		{"claim", []any{id}},
		{"pending", []any{id, []any{New("kind", "sentinel_run", "id", "original")}, New("ok", true, "text", "Accepted")}},
		{"requestCancellation", []any{id}},
	} {
		if _, err := profile.call(step.method, step.args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for {
		host.mu.Lock()
		due, active := profile.polls[id], profile.active[id] != nil
		host.mu.Unlock()
		if due != 0 && !active {
			break
		}
		if polls.Load() > 1 || time.Now().After(deadline) {
			t.Fatal("failed cancellation observation ran again before repair", polls.Load())
		}
		time.Sleep(time.Millisecond)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	if polls.Load() != 1 {
		t.Fatal("ignored retained observation deadline", polls.Load())
	}
	host.mu.Lock()
	profile.polls[id] = float64(time.Now().UnixMilli() - 1)
	host.mu.Unlock()
	if result := awaitExecution(t, profile, id); result.Get("status") != "cancelled" || polls.Load() != 2 {
		t.Fatal("cancelled observation did not recover", string(Encode(result)), polls.Load())
	}
}

func TestJobHostExternalCancellationRetriesAndSharesInFlightStop(t *testing.T) {
	started, held := make(chan struct{}, 1), make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	var cancellations, executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return nil, errors.New("must not execute accepted work")
		},
		Cancel: func(_ context.Context, job *Object) error {
			if !j.DeepEqual(job.Get("external"), []any{New("kind", "video", "id", "accepted-handle")}) {
				return errors.New("wrong cancellation target")
			}
			if cancellations.Add(1) == 1 {
				return errors.New("Provider unavailable")
			}
			started <- struct{}{}
			<-held
			return nil
		},
		Poll: func(context.Context, *Object) (*Object, error) {
			return New("ok", false, "text", "Original cancellation result", "data", New("command", New("status", "cancelled"))), nil
		},
	}, 1)
	t.Cleanup(release)
	job := enqueueExecution(t, profile, executionInput("external-stop"))
	id := str(job.Get("id"))
	if _, err := profile.call("claim", id); err != nil {
		t.Fatal(err)
	}
	if _, err := profile.call("pending", id, []any{New("kind", "video", "id", "accepted-handle")}, New("ok", true, "text", "Accepted")); err != nil {
		t.Fatal(err)
	}
	if _, err := profile.Cancel(t.Context(), id); err == nil || err.Error() != "Provider unavailable" {
		t.Fatal("failed cancellation claimed settlement", err)
	}
	current, err := profile.call("get", id)
	if err != nil || obj(current).Get("status") != "pending" || obj(current).Get("cancelRequested") != true {
		t.Fatal("failed stop lost accepted work or intent", current, err)
	}
	completed := make(chan error, 1)
	stop := func() {
		result, err := profile.Cancel(t.Context(), id)
		if err == nil && result.Get("status") != "cancelled" {
			err = errors.New("original action did not settle")
		}
		completed <- err
	}
	go stop()
	executionStarted(t, started)
	observer, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if _, err := profile.Cancel(observer, id); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("another observer completed before the accepted cancellation", err)
	}
	if cancellations.Load() != 2 {
		t.Fatal("second observer started another provider cancellation", cancellations.Load())
	}
	current, err = profile.call("get", id)
	if err != nil || obj(current).Get("status") != "pending" {
		t.Fatal("observer timeout discarded accepted cancellation", current, err)
	}
	release()
	select {
	case err := <-completed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shared cancellation did not finish")
	}
	if cancellations.Load() != 2 || executions.Load() != 0 {
		t.Fatal("in-flight cancellation or accepted work repeated", cancellations.Load(), executions.Load())
	}
	result, err := profile.call("getResult", id)
	if err != nil || obj(result).Get("text") != "Original cancellation result" {
		t.Fatal("original terminal outcome lost", result, err)
	}
}
