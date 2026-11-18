package conversations

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestJobHostDetachLeavesItsPhysicalInvocationAvailableToReplacement(t *testing.T) {
	started, physical := make(chan struct{}, 1), make(chan struct{})
	release := sync.OnceFunc(func() { close(physical) })
	var accepted, cancelled atomic.Int32
	var once sync.Once
	effects := JobEffects{
		Execute: func(ctx context.Context, _ *Object) (any, error) {
			once.Do(func() {
				accepted.Add(1)
				started <- struct{}{}
			})
			select {
			case <-physical:
				return New("ok", true, "text", "Original physical result"), nil
			case <-ctx.Done():
				if !errors.Is(context.Cause(ctx), ErrJobDetached) {
					cancelled.Add(1)
				}
				return nil, context.Cause(ctx)
			}
		},
		Adopt: func(context.Context, *Object) (bool, error) { return accepted.Load() == 1, nil },
	}
	host, old := executionFixture(t, effects, 1)
	t.Cleanup(release)
	job := enqueueExecution(t, old, executionInput("replace observer").Merge(New("resources", []any{"gpu"})))
	if err := old.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	waiting := make(chan error, 1)
	go func() { _, err := old.Wait(context.Background(), str(job.Get("id"))); waiting <- err }()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := host.Detach(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-waiting:
		if !errors.Is(err, ErrJobDetached) {
			t.Fatal("detached waiter did not preserve its recovery cause", err)
		}
	case <-time.After(time.Second):
		t.Fatal("detached waiter remained with the old owner")
	}
	if cancelled.Load() != 0 || accepted.Load() != 1 {
		t.Fatal("owner replacement cancelled or repeated the physical action")
	}
	executionStatus(t, old, str(job.Get("id")), "running")
	if _, err := old.Enqueue(executionInput("must wait for replacement")); !errors.Is(err, ErrJobDetached) {
		t.Fatal("detached owner accepted another action", err)
	}
	if _, err := old.Cancel(context.Background(), str(job.Get("id"))); !errors.Is(err, ErrJobDetached) {
		t.Fatal("detached owner started physical cancellation", err)
	}
	_, profile := replacementExecution(t, old, effects)
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	release()
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "Original physical result" || accepted.Load() != 1 {
		t.Fatal("replacement did not adopt the original invocation", string(Encode(completed)))
	}
}

func TestJobHostDetachPreservesAReturnedOutcomeWhenItsSourceIsUnavailable(t *testing.T) {
	var executions, acknowledgements atomic.Int32
	retained := make(chan *Object, 1)
	var chats string
	host, old := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			if err := os.Rename(chats, chats+"-held"); err != nil {
				return nil, err
			}
			return New("ok", true, "text", "Already completed before replacement"), nil
		},
		Retain: func(_ context.Context, checkpoint *Object) error {
			for _, state := range obj(checkpoint.Get("jobs")).Values() {
				if len(obj(obj(state).Get("outcomes")).Keys()) > 0 {
					select {
					case retained <- checkpoint:
					default:
					}
				}
			}
			return nil
		},
		Acknowledge: func(context.Context, *Object) error { acknowledgements.Add(1); return nil },
	}, 1)
	chats = filepath.Join(filepath.Dir(old.root), "chats")
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	job := enqueueExecution(t, old, executionInput("returned during replacement"))
	if err := old.Tick(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-retained:
	case <-time.After(2 * time.Second):
		t.Fatal("provider did not return its accepted output")
	}
	stopping := make(chan error, 1)
	go func() { stopping <- host.Stop(context.Background()) }()
	deadline := time.Now().Add(time.Second)
	for {
		host.mu.Lock()
		began := host.stopping
		host.mu.Unlock()
		if began {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled full drain did not begin")
		}
		time.Sleep(time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := host.Detach(ctx); err != nil {
		t.Fatal("replacement waited for storage instead of retaining the accepted outcome", err)
	}
	select {
	case err := <-stopping:
		if !errors.Is(err, ErrJobDetached) {
			t.Fatal("superseded full drain claimed to have settled unpublished work", err)
		}
	case <-time.After(time.Second):
		t.Fatal("superseded full drain did not hand back its recovery cause")
	}
	if acknowledgements.Load() != 0 || executions.Load() != 1 || host.owner.jobOutcome(old.root, str(job.Get("id"))) == nil {
		t.Fatal("detach acknowledged or forgot an unpublished effect")
	}
	if _, err := os.Stat(chats); !os.IsNotExist(err) {
		t.Fatal("detach recreated its unavailable source", err)
	}
	if err := os.Rename(chats+"-held", chats); err != nil {
		t.Fatal(err)
	}
	_, profile := replacementExecution(t, old, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return nil, errors.New("Must not execute again")
		},
		Acknowledge: func(context.Context, *Object) error { acknowledgements.Add(1); return nil },
	})
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "Already completed before replacement" || executions.Load() != 1 {
		t.Fatal("returned output was lost during owner replacement", string(Encode(completed)))
	}
	ctx2, cancel2 := context.WithTimeout(context.Background(), time.Second)
	defer cancel2()
	if err := profile.host.Stop(ctx2); err != nil || acknowledgements.Load() != 1 {
		t.Fatal("replacement did not acknowledge after canonical settlement", err, acknowledgements.Load())
	}
}

func TestJobHostDetachDoesNotClaimHandoffUntilItsCheckpointIsRetained(t *testing.T) {
	var repaired atomic.Bool
	var mirrored atomic.Int32
	host, profile := executionFixture(t, JobEffects{Retain: func(_ context.Context, checkpoint *Object) error {
		if !repaired.Load() {
			return errors.New("Original provider listener unavailable")
		}
		if len(obj(checkpoint.Get("jobs")).Keys()) == 0 {
			t.Error("accepted source guards were omitted from replacement")
		}
		mirrored.Add(1)
		return nil
	}}, 1)
	t.Cleanup(func() { repaired.Store(true) })
	enqueueExecution(t, profile, executionInput("retain owner handoff"))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := host.Detach(ctx); !errors.Is(err, context.DeadlineExceeded) || mirrored.Load() != 0 {
		t.Fatal("unretained handoff reported success", err)
	}
	repaired.Store(true)
	ctx2, cancel2 := context.WithTimeout(context.Background(), time.Second)
	defer cancel2()
	if err := host.Detach(ctx2); err != nil || mirrored.Load() != 1 {
		t.Fatal("checkpoint handoff could not resume after listener repair", err, mirrored.Load())
	}
}

func TestJobHostDetachStopsAnInFlightDeliveryObserver(t *testing.T) {
	observing := make(chan struct{}, 1)
	host, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			return New("ok", true, "text", "Completed before delivery"), nil
		},
		Deliver: func(ctx context.Context, _ *Object) (bool, error) {
			observing <- struct{}{}
			<-ctx.Done()
			return false, context.Cause(ctx)
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("delivery observer"))
	ticked := make(chan error, 1)
	go func() { ticked <- profile.Tick() }()
	executionStarted(t, observing)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := host.Detach(ctx); err != nil {
		t.Fatal("delivery observation prevented execution-owner handoff", err)
	}
	if err := <-ticked; err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(job.Get("id")), "succeeded")
}
