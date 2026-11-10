package conversations

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestJobHostCallbackAndModelWaitForTheirOwnResultBoundary(t *testing.T) {
	var calls atomic.Int32
	var completed atomic.Bool
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			calls.Add(1)
			return New("ok", true, "text", "Accepted once", "data", New("items", []any{New("id", "original-target")})), nil
		},
		Poll: func(context.Context, *Object) (*Object, error) {
			if completed.Load() {
				return New("ok", true, "text", "Observed completion"), nil
			}
			return nil, nil
		},
	}, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	input := executionInput("callback-boundary").Merge(New("name", "mcp__sentinel__task_runs_enqueue"))
	accepted, err := profile.DispatchCallback(ctx, input)
	if err != nil || accepted.Get("status") != "pending" || obj(accepted.Get("result")).Get("text") != "Accepted once" {
		t.Fatal("raw callback waited for the external action or lost its accepted result", string(Encode(accepted)), err)
	}
	model := make(chan *Object, 1)
	go func() {
		result, err := profile.Dispatch(ctx, input)
		if err != nil {
			result = New("error", err.Error())
		}
		model <- result
	}()
	select {
	case result := <-model:
		t.Fatal("model-facing caller returned external acceptance as completion", string(Encode(result)))
	default:
	}
	completed.Store(true)
	select {
	case result := <-model:
		if result.Get("status") != "succeeded" || obj(result.Get("result")).Get("text") != "Observed completion" || calls.Load() != 1 {
			t.Fatal("model-facing caller lost the single actual completion", string(Encode(result)), calls.Load())
		}
	case <-ctx.Done():
		t.Fatal("model-facing caller did not observe completion")
	}
}

func TestJobHostStopReleasesPendingWaitersWithoutCancellingAcceptedWork(t *testing.T) {
	host, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			return New("ok", true, "text", "Accepted once", "data", New("items", []any{New("id", "original-target")})), nil
		},
		Poll: func(context.Context, *Object) (*Object, error) { return nil, nil },
	}, 1)
	input := executionInput("pending-stop").Merge(New("name", "mcp__sentinel__task_runs_enqueue"))
	job := enqueueExecution(t, profile, input)
	finished := make(chan error, 1)
	go func() { _, err := profile.Dispatch(context.Background(), input); finished <- err }()
	executionStatus(t, profile, str(job.Get("id")), "pending")
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	defer host.Detach(context.Background())
	if err := host.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if !errors.Is(err, ErrJobShutdown) {
			t.Fatal("pending waiter lost its shutdown cause", err)
		}
	case <-ctx.Done():
		t.Fatal("pending waiter remained with a stopped execution host")
	}
	current, err := profile.call("getMetadata", job.Get("id"))
	if err != nil || obj(current).Get("status") != "pending" || obj(current).Get("cancelRequested") == true {
		t.Fatal("shutdown cancelled or discarded accepted external work", string(Encode(current)), err)
	}
}

func TestJobHostIdleKeepsAnAcceptedDirectCallUntilItsResultReturns(t *testing.T) {
	host, profile := executionFixture(t, JobEffects{}, 1)
	if !host.Idle() {
		t.Fatal("fresh execution host invented an active call")
	}
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(release) }) }
	t.Cleanup(finish)
	done := make(chan error, 1)
	go func() {
		_, err := profile.RunDirect(t.Context(), "accepted-direct", func(context.Context) (any, error) {
			close(started)
			<-release
			return "Original direct result", nil
		})
		done <- err
	}()
	<-started
	if host.Idle() {
		t.Fatal("direct execution without a queued record became idle")
	}
	finish()
	if err := <-done; err != nil || !host.Idle() {
		t.Fatal("completed direct call did not release its native lifetime", err)
	}
}

func TestDirectCallbacksShareDrainAndDoNotTakeAnOrdinarySlot(t *testing.T) {
	for _, detach := range []bool{false, true} {
		t.Run(map[bool]string{false: "stop", true: "detach"}[detach], func(t *testing.T) {
			ordinaryStarted, ordinaryDone := make(chan struct{}), make(chan struct{})
			var ordinaryCalls atomic.Int32
			host, profile := executionFixture(t, JobEffects{
				Execute: func(ctx context.Context, job *Object) (any, error) {
					ordinaryCalls.Add(1)
					close(ordinaryStarted)
					<-ctx.Done()
					<-ordinaryDone
					return New("ok", true, "text", "Accepted ordinary result"), nil
				},
			}, 1)
			enqueueExecution(t, profile, executionInput("ordinary"))
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			<-ordinaryStarted
			directStarted, directCancelled, directDone := make(chan struct{}), make(chan error, 1), make(chan struct{})
			returned := make(chan any, 1)
			go func() {
				value, err := profile.RunDirect(context.Background(), "direct:original", func(ctx context.Context) (any, error) {
					close(directStarted)
					<-ctx.Done()
					directCancelled <- context.Cause(ctx)
					<-directDone
					return "Original raw direct reply", nil
				})
				if err != nil {
					returned <- err
				} else {
					returned <- value
				}
			}()
			select {
			case <-directStarted:
			case <-time.After(2 * time.Second):
				t.Fatal("Immediate callback waited for the ordinary slot")
			}
			stopped := make(chan error, 1)
			go func() {
				if detach {
					stopped <- host.Detach(context.Background())
				} else {
					stopped <- host.Stop(context.Background())
				}
			}()
			cause := <-directCancelled
			expected := ErrJobShutdown
			if detach {
				expected = ErrJobDetached
			}
			if !errors.Is(cause, expected) {
				t.Fatal("Direct callback lost shutdown/detach cause", cause)
			}
			select {
			case err := <-stopped:
				t.Fatal("Host finished before live direct/ordinary callbacks", err)
			default:
			}
			close(ordinaryDone)
			close(directDone)
			if value := <-returned; value != "Original raw direct reply" {
				t.Fatal("Accepted direct reply was normalized or discarded", value)
			}
			if err := <-stopped; err != nil {
				t.Fatal(err)
			}
			if ordinaryCalls.Load() != 1 {
				t.Fatal("Direct lifecycle repeated ordinary work", ordinaryCalls.Load())
			}
			if _, err := profile.RunDirect(context.Background(), "direct:late", func(context.Context) (any, error) {
				t.Error("New direct callback admitted after stop")
				return nil, nil
			}); !errors.Is(err, expected) {
				t.Fatal("Closed direct admission lost its cause", err)
			}
		})
	}
}

func TestDispatchObserverDetachDoesNotBecomeUserCancellation(t *testing.T) {
	started, cancelled, release := make(chan *Object, 1), make(chan struct{}), make(chan struct{})
	finish := sync.OnceFunc(func() { close(release) })
	defer finish()
	_, profile := executionFixture(t, JobEffects{Execute: func(ctx context.Context, job *Object) (any, error) {
		started <- job
		select {
		case <-ctx.Done():
			close(cancelled)
			<-release
		case <-release:
		}
		return New("ok", true, "text", "Original accepted work"), nil
	}}, 1)
	observer, detach := context.WithCancelCause(context.Background())
	defer detach(nil)
	returned := make(chan error, 1)
	go func() {
		_, err := profile.Dispatch(observer, executionInput("observed"))
		returned <- err
	}()
	job := <-started
	detach(ErrJobDetached)
	if err := <-returned; !errors.Is(err, ErrJobDetached) {
		t.Fatal("Observer lost its detach cause", err)
	}
	select {
	case <-cancelled:
		t.Fatal("Replacing an observer explicitly cancelled accepted work")
	case <-time.After(100 * time.Millisecond):
	}
	current, err := profile.call("getMetadata", job.Get("id"))
	if err != nil || obj(current).Get("cancelRequested") == true {
		t.Fatal("Observer detach persisted a user cancellation", string(Encode(current)), err)
	}
	finish()
	if result := awaitExecution(t, profile, str(job.Get("id"))); obj(result.Get("result")).Get("text") != "Original accepted work" {
		t.Fatal("Detached observation lost accepted output", string(Encode(result)))
	}
}
