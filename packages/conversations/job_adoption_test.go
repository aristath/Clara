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

	j "github.com/aristath/go-storage/jsonvalue"
)

// Leave the exact canonical pre-effect claim a replaced Core would leave. The
// controlled physical provider lives outside that owner's lifetime.
func preadmitExecution(t *testing.T, profile *JobExecutor, job *Object) *Object {
	t.Helper()
	value, err := profile.call("runtimePlan", New("concurrency", float64(8)), profile.runtimeFacts().Merge(New("initializing", false)))
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range arr(obj(value).Get("ready")) {
		step := obj(item)
		if obj(step.Get("job")).Get("id") != job.Get("id") {
			continue
		}
		accepted, err := profile.claim(obj(step.Get("job")), obj(step.Get("admission")), true)
		if err != nil || !accepted {
			t.Fatal("controlled execution was not admitted", err)
		}
		full, err := profile.call("get", job.Get("id"))
		if err != nil || obj(full).Get("status") != "running" {
			t.Fatal("canonical running action was not saved", err)
		}
		return obj(full)
	}
	t.Fatal("new execution was not schedulable")
	return nil
}

func replacementExecution(t *testing.T, previous *JobExecutor, effects JobEffects) (*JobHost, *JobExecutor) {
	t.Helper()
	checkpoint := previous.host.owner.Checkpoint()
	var stop error
	if previous.host.isDetached() {
		stop = previous.host.Detach(context.Background())
	} else {
		stop = previous.host.Stop(context.Background())
	}
	if stop != nil {
		t.Fatal(stop)
	}
	// A new process has no cached inventory. Retain the actual saved guard and
	// canonical files, rather than carrying an old writer into the replacement.
	autonomyMutex.Lock()
	delete(jobEngines, previous.root)
	autonomyMutex.Unlock()
	owner := &Owner{}
	owner.Observe(checkpoint)
	host := NewJobHost(owner, effects, New(), 1)
	profile, err := host.Profile(previous.user, previous.root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := host.Stop(ctx); err != nil {
			t.Error(err)
		}
	})
	return host, profile
}

func TestJobHostAdoptsASurvivingPhysicalActionBeforeRecoveringItsClaim(t *testing.T) {
	held, attached := make(chan struct{}), make(chan struct{}, 1)
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("surviving").Merge(New("resources", []any{"gpu"}))))
	var adopted, ordinary atomic.Int32
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	host, profile := replacementExecution(t, old, JobEffects{
		Adopt: func(_ context.Context, candidate *Object) (bool, error) {
			adopted.Add(1)
			return candidate.Get("id") == job.Get("id"), nil
		},
		Execute: func(_ context.Context, candidate *Object) (any, error) {
			if candidate.Get("id") == job.Get("id") {
				attached <- struct{}{}
				<-held
				return New("ok", true, "text", "Original provider result"), nil
			}
			ordinary.Add(1)
			return New("ok", true, "text", "Next action"), nil
		},
	})
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, attached)
	second, err := host.Profile("second", jobTestRoot(t))
	if err != nil {
		t.Fatal(err)
	}
	input := executionInput("next").Merge(New("resources", []any{"gpu"}))
	obj(input.Get("owner")).Set("userId", "second")
	next := enqueueExecution(t, second, input)
	if err := second.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(job.Get("id")), "running")
	executionStatus(t, second, str(next.Get("id")), "queued")
	if err := profile.Recover(); err != nil || adopted.Load() != 1 || ordinary.Load() != 0 {
		t.Fatal("live registration was duplicated or lost its lease", err, adopted.Load(), ordinary.Load())
	}
	release()
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "Original provider result" {
		t.Fatal("recovery discarded the original outcome", string(Encode(completed)))
	}
	if awaitExecution(t, second, str(next.Get("id"))).Get("status") != "succeeded" || ordinary.Load() != 1 {
		t.Fatal("successor did not acquire the restored lease after settlement")
	}
}

func TestJobHostAdoptionObservationFailurePreservesTheRunningAction(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("observe before recovery")))
	var repaired atomic.Bool
	var attached atomic.Int32
	_, profile := replacementExecution(t, old, JobEffects{
		Adopt: func(context.Context, *Object) (bool, error) {
			if !repaired.Load() {
				return false, errors.New("Provider host is temporarily unavailable")
			}
			return true, nil
		},
		Execute: func(context.Context, *Object) (any, error) {
			attached.Add(1)
			return New("ok", true, "text", "Accepted output retained by provider"), nil
		},
	})
	if err := profile.Recover(); err == nil {
		t.Fatal("failed adoption observation was treated as authoritative absence")
	}
	executionStatus(t, profile, str(job.Get("id")), "running")
	if attached.Load() != 0 {
		t.Fatal("failed observation dispatched another action")
	}
	repaired.Store(true)
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || attached.Load() != 1 {
		t.Fatal("adoption did not recover after provider repair", string(Encode(completed)))
	}
}

func TestJobHostAdoptedResultWaitsForItsOriginalStorage(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("accepted before replacement")))
	chats := filepath.Join(filepath.Dir(old.root), "chats")
	var attached atomic.Int32
	_, profile := replacementExecution(t, old, JobEffects{
		Adopt: func(context.Context, *Object) (bool, error) { return true, nil },
		Execute: func(context.Context, *Object) (any, error) {
			attached.Add(1)
			if err := os.Rename(chats, chats+"-held"); err != nil {
				return nil, err
			}
			return New("ok", true, "text", "Output already accepted"), nil
		},
	})
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(chats + "-held"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled provider did not return")
		}
		time.Sleep(time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := profile.Wait(ctx, str(job.Get("id"))); err == nil {
		t.Fatal("accepted result reported durable before source repair")
	}
	if _, err := os.Stat(chats); !os.IsNotExist(err) {
		t.Fatal("missing source was recreated", err)
	}
	if err := os.Rename(chats+"-held", chats); err != nil {
		t.Fatal(err)
	}
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "Output already accepted" || attached.Load() != 1 {
		t.Fatal("adopted output was discarded or action repeated", string(Encode(completed)))
	}
}

func TestJobHostCancellationAdoptsBeforeClaimingAnAcceptedActionWasCancelled(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("cancel after replacement")))
	held, attached := make(chan struct{}), make(chan struct{}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	_, profile := replacementExecution(t, old, JobEffects{
		Adopt: func(_ context.Context, candidate *Object) (bool, error) {
			if candidate.Get("cancelRequested") != true {
				t.Error("cancellation was not durable before reattaching the physical action")
			}
			return true, nil
		},
		Execute: func(ctx context.Context, _ *Object) (any, error) {
			if !errors.Is(context.Cause(ctx), context.Canceled) {
				t.Error("reattachment could start unaccepted work before observing cancellation")
			}
			attached <- struct{}{}
			<-held
			return New("ok", true, "text", "Physical action completed"), nil
		},
	})
	cancelled := make(chan *Object, 1)
	go func() {
		result, err := profile.Cancel(context.Background(), str(job.Get("id")))
		if err != nil {
			t.Error(err)
		}
		cancelled <- result
	}()
	executionStarted(t, attached)
	select {
	case <-cancelled:
		t.Fatal("replacement claimed to cancel a still-running physical action")
	case <-time.After(20 * time.Millisecond):
	}
	release()
	select {
	case result := <-cancelled:
		if result.Get("status") != "succeeded" {
			t.Fatal("replacement discarded the physical result", string(Encode(result)))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("replacement cancellation did not settle")
	}
}

func TestJobHostAbortedAdoptionStillRetrievesTheAlreadyAcceptedOutcome(t *testing.T) {
	var attached atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(ctx context.Context, _ *Object) (any, error) {
		if ctx.Err() == nil {
			t.Error("controlled adoption was not already cancelled")
		}
		attached.Add(1)
		return New("ok", true, "text", "Action had already completed"), nil
	}}, 1)
	job := preadmitExecution(t, profile, enqueueExecution(t, profile, executionInput("aborted adoption")))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	profile.run(ctx, job, true)
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || attached.Load() != 1 {
		t.Fatal("already accepted outcome was replaced by a cancellation", string(Encode(completed)))
	}
}

func TestJobHostRestoresAReturnedOutcomeWithoutReenteringItsEffect(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("returned before replacement")))
	raw := New("ok", true, "text", "Already completed 🌿", "data", New("assetId", "original"), "attachments", []any{New("assetId", "original")})
	old.host.owner.retainJobOutcome(old.root, str(job.Get("id")), New("job", job, "raw", raw, "failure", nil))
	// Ordinary store observations must not drop a returned, unpublished result.
	if _, err := old.call("listMetadata"); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	_, profile := replacementExecution(t, old, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		calls.Add(1)
		return nil, errors.New("Must not execute again")
	}})
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "succeeded" || !j.DeepEqual(completed.Get("result"), raw) || calls.Load() != 0 {
		t.Fatal("returned outcome was changed or executed again", string(Encode(completed)), calls.Load())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := profile.host.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if outcome := profile.host.owner.jobOutcome(profile.root, str(job.Get("id"))); outcome != nil {
		t.Fatal("durably published outcome remained in the recovery checkpoint", string(Encode(outcome)))
	}
}

func TestJobHostRestoresAnUncertainReturnedErrorWithoutReenteringItsEffect(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("returned error before replacement")))
	failure := New("message", "Provider reply was lost", "outcomeUnknown", true, "storage", false, "aborted", false, "shutdown", false)
	old.host.owner.retainJobOutcome(old.root, str(job.Get("id")), New("job", job, "raw", nil, "failure", failure))
	var calls atomic.Int32
	_, profile := replacementExecution(t, old, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		calls.Add(1)
		return nil, errors.New("Must not execute again")
	}})
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "unknown" || obj(completed.Get("result")).Get("text") != failure.Get("message") || calls.Load() != 0 {
		t.Fatal("uncertain result became permission to repeat the action", string(Encode(completed)))
	}
}

func TestJobHostRestoresAPendingProvidersReturnedCompletion(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("returned observation before replacement").Merge(New("name", "video_render"))))
	if _, err := old.call("pending", job.Get("id"), []any{New("kind", "video", "id", "remote")}, New("ok", true, "text", "Accepted")); err != nil {
		t.Fatal(err)
	}
	full, err := old.call("get", job.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	job = obj(full)
	raw := New("ok", true, "text", "Original video published", "data", New("assetId", "video"))
	old.host.owner.retainJobOutcome(old.root, str(job.Get("id")), New("job", job, "raw", raw, "failure", nil))
	var polls atomic.Int32
	_, profile := replacementExecution(t, old, JobEffects{Poll: func(context.Context, *Object) (*Object, error) {
		polls.Add(1)
		return nil, errors.New("Must not observe/publish again")
	}})
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "succeeded" || !j.DeepEqual(completed.Get("result"), raw) || polls.Load() != 0 {
		t.Fatal("returned completion was observed or published again", string(Encode(completed)))
	}
}

func TestJobHostRecoversACanonicalPublicationBeforeItsOutcomeCheckpointWasCleared(t *testing.T) {
	_, old := executionFixture(t, JobEffects{}, 1)
	job := preadmitExecution(t, old, enqueueExecution(t, old, executionInput("published before reply loss")))
	raw := New("ok", true, "text", "Already durably saved")
	old.host.owner.retainJobOutcome(old.root, str(job.Get("id")), New("job", job, "raw", raw, "failure", nil))
	if _, err := old.call("complete", job.Get("id"), raw); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	_, profile := replacementExecution(t, old, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		calls.Add(1)
		return nil, errors.New("Must not execute again")
	}})
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	if profile.host.owner.jobOutcome(profile.root, str(job.Get("id"))) != nil || calls.Load() != 0 {
		t.Fatal("a canonical completion left obsolete returned state or repeated its action")
	}
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || !j.DeepEqual(completed.Get("result"), raw) {
		t.Fatal("canonical completion changed while clearing its old observation", string(Encode(completed)))
	}
}
