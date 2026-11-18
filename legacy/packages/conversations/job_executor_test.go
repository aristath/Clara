package conversations

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func executionFixture(t *testing.T, effects JobEffects, concurrency int) (*JobHost, *JobExecutor) {
	t.Helper()
	root := jobTestRoot(t)
	host := NewJobHost(&Owner{}, effects, New("workflows", []any{"foreach", "repeat"}), concurrency)
	profile, err := host.Profile("user-1", root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var err error
		if host.isDetached() {
			err = host.Detach(ctx)
		} else {
			err = host.Stop(ctx)
		}
		if err != nil {
			t.Error("fixture host did not settle", err)
		}
	})
	return host, profile
}

func executionInput(call string) *Object {
	return jobTestInput().Merge(New("name", "action", "callId", call, "resources", []any{}))
}

func enqueueExecution(t *testing.T, profile *JobExecutor, input *Object) *Object {
	t.Helper()
	job, err := profile.Enqueue(input)
	if err != nil {
		t.Fatal(err)
	}
	return job
}

func awaitExecution(t *testing.T, profile *JobExecutor, id string) *Object {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	job, err := profile.Wait(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return job
}

func executionStatus(t *testing.T, profile *JobExecutor, id, status string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		job, err := profile.call("getMetadata", id)
		if err == nil && obj(job).Get("status") == status {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("job did not reach %s: %s %v", status, Encode(job), err)
		}
		time.Sleep(time.Millisecond)
	}
}

func executionStarted(t *testing.T, started <-chan struct{}) {
	t.Helper()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("controlled execution did not start")
	}
}

func TestJobHostSharesPhysicalResourceLeasesAcrossProfiles(t *testing.T) {
	secondRoot := jobTestRoot(t)
	held, started := make(chan struct{}), make(chan struct{}, 1)
	var calls atomic.Int32
	host, first := executionFixture(t, JobEffects{Execute: func(ctx context.Context, job *Object) (any, error) {
		calls.Add(1)
		if job.Get("callId") == "first" {
			started <- struct{}{}
			<-held
		}
		return New("ok", true, "text", job.Get("callId")), nil
	}}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	second, err := host.Profile("second", secondRoot)
	if err != nil {
		t.Fatal(err)
	}
	a := enqueueExecution(t, first, executionInput("first").Merge(New("resources", []any{"shared:gpu"})))
	input := executionInput("second").Merge(New("resources", []any{"shared:gpu"}))
	obj(input.Get("owner")).Set("userId", "second")
	b := enqueueExecution(t, second, input)
	if err := first.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	if err := second.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, second, str(b.Get("id")), "queued")
	if calls.Load() != 1 {
		t.Fatal("another profile acquired a live physical lease")
	}
	release()
	if awaitExecution(t, first, str(a.Get("id"))).Get("status") != "succeeded" || awaitExecution(t, second, str(b.Get("id"))).Get("status") != "succeeded" {
		t.Fatal("queued work did not continue after lease release")
	}
	if calls.Load() != 2 {
		t.Fatal("physical action was duplicated")
	}
}

func TestJobHostCoordinatorCanAwaitAChildWithOneOrdinarySlot(t *testing.T) {
	var profile *JobExecutor
	var calls atomic.Int32
	_, profile = executionFixture(t, JobEffects{Execute: func(ctx context.Context, job *Object) (any, error) {
		calls.Add(1)
		if job.Get("callId") == "coordinator" {
			child, err := profile.Enqueue(executionInput("child"))
			if err != nil {
				return nil, err
			}
			completed, err := profile.Wait(ctx, str(child.Get("id")))
			if err != nil {
				return nil, err
			}
			return completed.Get("result"), nil
		}
		return New("ok", true, "text", "child finished"), nil
	}}, 1)
	parent := enqueueExecution(t, profile, executionInput("coordinator").Merge(New("name", "run_playbook")))
	completed := awaitExecution(t, profile, str(parent.Get("id")))
	if completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "child finished" || calls.Load() != 2 {
		t.Fatal("coordinator/child execution changed", string(Encode(completed)), calls.Load())
	}
}

func TestJobHostPendingVideoHoldsItsLeaseBetweenPolls(t *testing.T) {
	var calls atomic.Int32
	var ready atomic.Bool
	_, profile := executionFixture(t, JobEffects{
		Execute: func(ctx context.Context, job *Object) (any, error) {
			calls.Add(1)
			if job.Get("name") == "video_render" {
				return New("ok", true, "text", "Accepted", "data", New("video_job_id", "remote")), nil
			}
			return New("ok", true, "text", "image completed"), nil
		},
		Poll: func(context.Context, *Object) (*Object, error) {
			if ready.Load() {
				return New("ok", true, "text", "video completed"), nil
			}
			return nil, nil
		},
	}, 8)
	video := enqueueExecution(t, profile, executionInput("video").Merge(New("name", "video_render", "resources", []any{"video:gpu"})))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(video.Get("id")), "pending")
	image := enqueueExecution(t, profile, executionInput("image").Merge(New("resources", []any{"video:gpu"})))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(image.Get("id")), "queued")
	if calls.Load() != 1 {
		t.Fatal("pending video lost its lease")
	}
	ready.Store(true)
	if awaitExecution(t, profile, str(video.Get("id"))).Get("status") != "succeeded" || awaitExecution(t, profile, str(image.Get("id"))).Get("status") != "succeeded" || calls.Load() != 2 {
		t.Fatal("accepted video was repeated or blocked its successor")
	}
}

func TestJobHostCancellationPreservesAnUninterruptibleReportedOutcome(t *testing.T) {
	started, held := make(chan struct{}, 1), make(chan struct{})
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		started <- struct{}{}
		<-held
		return New("ok", true, "text", "Side effect completed"), nil
	}}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	job := enqueueExecution(t, profile, executionInput("uninterruptible"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	cancelled := make(chan *Object, 1)
	go func() {
		result, err := profile.Cancel(context.Background(), str(job.Get("id")))
		if err != nil {
			t.Error(err)
		}
		cancelled <- result
	}()
	select {
	case <-cancelled:
		t.Fatal("cancellation invented an outcome before the effect settled")
	case <-time.After(20 * time.Millisecond):
	}
	release()
	select {
	case result := <-cancelled:
		if result.Get("status") != "succeeded" || obj(result.Get("result")).Get("text") != "Side effect completed" {
			t.Fatal("cancellation discarded the actual outcome", string(Encode(result)))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("cancellation did not settle")
	}
}

func TestJobHostWaitTimeoutDoesNotCancelOrRepeatAcceptedWork(t *testing.T) {
	started, held := make(chan struct{}, 1), make(chan struct{})
	var calls, cancellations atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(ctx context.Context, job *Object) (any, error) {
		calls.Add(1)
		started <- struct{}{}
		select {
		case <-held:
			return New("ok", true, "text", "Finished once"), nil
		case <-ctx.Done():
			cancellations.Add(1)
			return nil, context.Cause(ctx)
		}
	}}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	job := enqueueExecution(t, profile, executionInput("timed wait"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := profile.Wait(ctx, str(job.Get("id"))); err == nil || !strings.Contains(err.Error(), "Do not submit a duplicate") {
		t.Fatal("wait timeout did not preserve its recovery instruction", err)
	}
	if calls.Load() != 1 || cancellations.Load() != 0 {
		t.Fatal("waiting cancelled or repeated the action")
	}
	release()
	if awaitExecution(t, profile, str(job.Get("id"))).Get("status") != "succeeded" {
		t.Fatal("timed-out caller could not retrieve its original result")
	}
}

func TestJobHostPreservesUncertainProviderFailureWithoutReplay(t *testing.T) {
	var calls atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		calls.Add(1)
		return nil, &JobOutcomeUnknown{Err: errors.New("Provider reply was lost")}
	}}, 1)
	job := enqueueExecution(t, profile, executionInput("uncertain"))
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "unknown" || obj(obj(completed.Get("result")).Get("data")).Get("outcomeUnknown") != true {
		t.Fatal("unknown outcome became success/failure permission to retry", string(Encode(completed)))
	}
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatal("uncertain action was executed again")
	}
}

func TestJobHostShutdownRetainsReturnedOutcomeUntilStorageRecovers(t *testing.T) {
	started, held := make(chan struct{}, 1), make(chan struct{})
	retained := make(chan *Object, 1)
	var calls atomic.Int32
	host, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			calls.Add(1)
			started <- struct{}{}
			<-held
			return New("ok", true, "text", "Already completed"), nil
		},
		Retain: func(_ context.Context, checkpoint *Object) error {
			jobs := obj(checkpoint.Get("jobs"))
			for _, root := range jobs.Keys() {
				if len(obj(obj(jobs.Get(root)).Get("outcomes")).Keys()) > 0 {
					select {
					case retained <- checkpoint:
					default:
					}
				}
			}
			return nil
		},
	}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	job := enqueueExecution(t, profile, executionInput("returned"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	chats := filepath.Join(filepath.Dir(profile.root), "chats")
	if err := os.Rename(chats, chats+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	release()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := host.Stop(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("shutdown discarded uncommitted accepted work", err)
	}
	select {
	case checkpoint := <-retained:
		outcome := obj(obj(obj(obj(checkpoint.Get("jobs")).Get(profile.root)).Get("outcomes")).Get(str(job.Get("id"))))
		if obj(outcome.Get("raw")).Get("text") != "Already completed" {
			t.Fatal("source outage discarded the accepted outcome from the surviving-host checkpoint", string(Encode(checkpoint)))
		}
	default:
		t.Fatal("accepted outcome was not retained before local publication")
	}
	if _, err := os.Stat(chats); !os.IsNotExist(err) {
		t.Fatal("job settlement recreated unavailable source storage", err)
	}
	if err := os.Rename(chats+"-held", chats); err != nil {
		t.Fatal(err)
	}
	ctx2, cancel2 := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel2()
	if err := host.Stop(ctx2); err != nil {
		t.Fatal(err)
	}
	completed, err := profile.call("get", job.Get("id"))
	if err != nil || obj(completed).Get("status") != "succeeded" || obj(obj(completed).Get("result")).Get("text") != "Already completed" || calls.Load() != 1 {
		t.Fatal("returned outcome was lost or execution repeated", string(Encode(completed)), err)
	}
}

func TestJobHostShutdownWaitsForAcceptedExternalCancellation(t *testing.T) {
	started, held := make(chan struct{}, 1), make(chan struct{})
	host, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			return New("ok", true, "text", "Accepted", "data", New("video_job_id", "remote")), nil
		},
		Poll: func(context.Context, *Object) (*Object, error) { return nil, nil },
		Cancel: func(context.Context, *Object) error {
			started <- struct{}{}
			<-held
			return nil
		},
	}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	job := enqueueExecution(t, profile, executionInput("cancel remote").Merge(New("name", "video_render")))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(job.Get("id")), "pending")
	// The physical submission has settled; this is a separately accepted stop.
	profile.host.mu.Lock()
	active := profile.active[str(job.Get("id"))]
	profile.host.mu.Unlock()
	if active != nil {
		<-active.done
	}
	cancelled := make(chan error, 1)
	go func() { _, err := profile.Cancel(context.Background(), str(job.Get("id"))); cancelled <- err }()
	executionStarted(t, started)
	ctx, stop := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer stop()
	if err := host.Stop(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("shutdown discarded a live external cancellation", err)
	}
	release()
	select {
	case err := <-cancelled:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("accepted cancellation did not settle")
	}
	ctx2, stop2 := context.WithTimeout(context.Background(), time.Second)
	defer stop2()
	if err := host.Stop(ctx2); err != nil {
		t.Fatal(err)
	}
}

func TestCallerDeliveryKeepsTheResultUntilAllObserversRelease(t *testing.T) {
	_, profile := executionFixture(t, JobEffects{}, 1)
	job := enqueueExecution(t, profile, executionInput("caller handoff"))
	id := str(job.Get("id"))
	if _, err := profile.call("finish", id, "succeeded", New("ok", true, "text", "Accepted once")); err != nil {
		t.Fatal(err)
	}
	_, first := profile.subscribe(id)
	_, second := profile.subscribe(id)
	t.Cleanup(first)
	t.Cleanup(second)
	if err := profile.AcknowledgeDelivery(id); err != nil {
		t.Fatal(err)
	}
	checkRetained := func() {
		t.Helper()
		if err := profile.markDelivered(id); err != nil {
			t.Fatal(err)
		}
		value, err := profile.call("get", id)
		if err != nil || obj(obj(value).Get("result")).Get("text") != "Accepted once" || obj(value).Get("deliveredAt") != nil {
			t.Fatal("Caller handoff retired another observer's result", string(Encode(value)), err)
		}
	}
	checkRetained()
	first()
	checkRetained()
	second()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if err := profile.Tick(); err != nil {
			t.Fatal(err)
		}
		value, err := profile.call("getMetadata", id)
		if err == nil && (value == nil || obj(value).Get("deliveredAt") != nil) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Acknowledged caller result did not retire", value, err)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestJobHostRetriesDeliveryAcknowledgementWithoutRedelivering(t *testing.T) {
	delivered := make(chan struct{}, 1)
	var deliveries atomic.Int32
	var chats string
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) { return New("ok", true, "text", "Saved output"), nil },
		Deliver: func(context.Context, *Object) (bool, error) {
			deliveries.Add(1)
			if err := os.Rename(chats, chats+"-held"); err != nil {
				return false, err
			}
			delivered <- struct{}{}
			return true, nil
		},
	}, 1)
	chats = filepath.Join(filepath.Dir(profile.root), "chats")
	t.Cleanup(func() { _ = os.Rename(chats+"-held", chats) })
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	completed, err := profile.Dispatch(ctx, executionInput("deliver once"))
	if err != nil || completed.Get("status") != "succeeded" {
		t.Fatal("dispatch did not retain its immediate completion", err, string(Encode(completed)))
	}
	executionStarted(t, delivered)
	deadline := time.Now().Add(2 * time.Second)
	for {
		if profile.tickMu.TryLock() {
			profile.host.mu.Lock()
			pendingAcknowledgement := profile.delivered[str(completed.Get("id"))] != nil
			profile.host.mu.Unlock()
			profile.tickMu.Unlock()
			if pendingAcknowledgement {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("failed acknowledgement was not retained")
		}
		time.Sleep(time.Millisecond)
	}
	if err := os.Rename(chats+"-held", chats); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for {
		if err := profile.Tick(); err != nil {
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
			t.Fatal("delivery acknowledgement did not recover")
		}
		time.Sleep(time.Millisecond)
	}
	if deliveries.Load() != 1 {
		t.Fatal("accepted output was delivered again")
	}
}

func TestJobHostDispatchCancellationCancelsItsAcceptedJob(t *testing.T) {
	started := make(chan struct{}, 1)
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(ctx context.Context, job *Object) (any, error) {
		executions.Add(1)
		started <- struct{}{}
		<-ctx.Done()
		return nil, context.Cause(ctx)
	}}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	dispatched := make(chan struct{})
	go func() {
		_, _ = profile.Dispatch(ctx, executionInput("cancel dispatch"))
		close(dispatched)
	}()
	executionStarted(t, started)
	cancel()
	select {
	case <-dispatched:
	case <-time.After(2 * time.Second):
		t.Fatal("aborted caller remained blocked")
	}
	rows, err := profile.call("listMetadata")
	if err != nil || len(arr(rows)) != 1 {
		t.Fatal("accepted job was lost", string(Encode(rows)), err)
	}
	job := obj(arr(rows)[0])
	executionStatus(t, profile, str(job.Get("id")), "cancelled")
	result, err := profile.call("getResult", job.Get("id"))
	if err != nil || !j.DeepEqual(obj(result).Get("data"), New("cancelled", true)) {
		t.Fatal("caller cancellation became a failure", string(Encode(result)), err)
	}
	if executions.Load() != 1 {
		t.Fatal("caller cancellation repeated the action")
	}
}

func TestJobHostIsolatesAPanickingCallbackWithoutRepeatingItsAction(t *testing.T) {
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		panic("controlled callback failure")
	}}, 1)
	job := enqueueExecution(t, profile, executionInput("panic"))
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "unknown" || obj(obj(completed.Get("result")).Get("data")).Get("outcomeUnknown") != true {
		t.Fatal("callback failure lost its uncertain outcome", string(Encode(completed)))
	}
	if err := profile.Recover(); err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	if executions.Load() != 1 {
		t.Fatal("callback panic authorized a duplicate action")
	}
}

func TestJobHostKeepsAcceptedHandleWhenItsObservationCallbackPanics(t *testing.T) {
	var executions, observations atomic.Int32
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Accepted", "data", New("video_job_id", "accepted video")), nil
		},
		Poll: func(context.Context, *Object) (*Object, error) {
			if observations.Add(1) == 1 {
				panic("controlled observation failure")
			}
			return New("ok", true, "text", "Original video completed"), nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("observe existing").Merge(New("name", "video_render")))
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "succeeded" || executions.Load() != 1 || observations.Load() != 2 {
		t.Fatal("failed observation discarded or repeated accepted work", string(Encode(completed)))
	}
}

func TestJobHostSlowDeliveryDoesNotTrapAnotherCallersCancellation(t *testing.T) {
	held, started := make(chan struct{}), make(chan struct{}, 1)
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Completed"), nil
		},
		Deliver: func(ctx context.Context, job *Object) (bool, error) {
			if job.Get("callId") == "first" {
				started <- struct{}{}
				<-held
			}
			return true, nil
		},
	}, 1)
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := profile.Dispatch(ctx, executionInput("first")); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, started)
	ctx2, cancel2 := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel2()
	done := make(chan struct{})
	go func() {
		_, _ = profile.Dispatch(ctx2, executionInput("cancel while delivering"))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("slow delivery trapped a cancelled caller behind its own wait")
	}
	if executions.Load() != 1 {
		t.Fatal("cancelled queued action executed while another delivery was blocked")
	}
}

func TestJobHostLateCancellationSurvivesAStoppedHost(t *testing.T) {
	var executions atomic.Int32
	effects := JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", "Must not run"), nil
	}}
	host, profile := executionFixture(t, effects, 1)
	job := enqueueExecution(t, profile, executionInput("cancel after drain"))
	if err := host.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	requested, err := profile.Cancel(context.Background(), str(job.Get("id")))
	if err != nil || requested.Get("cancelRequested") != true || requested.Get("status") != "cancelled" {
		t.Fatal("late cancellation was discarded", err, string(Encode(requested)))
	}
	replacement := NewJobHost(host.owner, effects, nil, 1)
	t.Cleanup(func() { _ = replacement.Stop(context.Background()) })
	resumed, err := replacement.Profile("user-1", profile.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := resumed.Recover(); err != nil {
		t.Fatal(err)
	}
	if err := resumed.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, resumed, str(job.Get("id")), "cancelled")
	if executions.Load() != 0 {
		t.Fatal("replacement executed cancelled queued work")
	}
}

func TestJobHostRetainsItsSourceClaimBeforeStartingAPhysicalAction(t *testing.T) {
	var repaired atomic.Bool
	var executions atomic.Int32
	mirroring := make(chan struct{}, 1)
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Executed after claim retention"), nil
		},
		Retain: func(_ context.Context, checkpoint *Object) error {
			if len(obj(checkpoint.Get("jobs")).Keys()) == 0 {
				t.Error("no source claim was supplied to the surviving host")
			}
			if !repaired.Load() {
				select {
				case mirroring <- struct{}{}:
				default:
				}
				return errors.New("Surviving provider listener is temporarily unavailable")
			}
			return nil
		},
	}, 1)
	// Let fixture cleanup settle the accepted claim even after a failed assertion.
	t.Cleanup(func() { repaired.Store(true) })
	job := enqueueExecution(t, profile, executionInput("retain before effect"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, mirroring)
	executionStatus(t, profile, str(job.Get("id")), "running")
	if executions.Load() != 0 {
		t.Fatal("provider ran before its accepted source claim could survive replacement")
	}
	repaired.Store(true)
	if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || executions.Load() != 1 {
		t.Fatal("claim retention did not recover without duplicating execution", string(Encode(completed)))
	}
}

func TestJobHostAcknowledgesAfterCanonicalSaveAndReleasesCompletedResourcesDuringRetry(t *testing.T) {
	var repaired atomic.Bool
	var executions, acknowledgements atomic.Int32
	acknowledging := make(chan struct{}, 1)
	var profile *JobExecutor
	host, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Accepted output"), nil
		},
		Acknowledge: func(_ context.Context, job *Object) error {
			current, err := profile.call("getMetadata", job.Get("id"))
			if err != nil || obj(current).Get("status") != "succeeded" {
				t.Error("provider receipt was acknowledged before canonical completion", err, string(Encode(current)))
			}
			if job.Get("callId") == "first" {
				acknowledgements.Add(1)
				if !repaired.Load() {
					select {
					case acknowledging <- struct{}{}:
					default:
					}
					return errors.New("Receipt acknowledgement reply was lost")
				}
			}
			return nil
		},
	}, 1)
	t.Cleanup(func() { repaired.Store(true) })
	first := enqueueExecution(t, profile, executionInput("first").Merge(New("resources", []any{"gpu"})))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStarted(t, acknowledging)
	if host.owner.jobOutcome(profile.root, str(first.Get("id"))) == nil {
		t.Fatal("accepted result was forgotten before receipt acknowledgement")
	}
	second := enqueueExecution(t, profile, executionInput("second").Merge(New("resources", []any{"gpu"})))
	if completed := awaitExecution(t, profile, str(second.Get("id"))); completed.Get("status") != "succeeded" || executions.Load() != 2 {
		t.Fatal("a lost acknowledgement retained a completed physical lease", string(Encode(completed)), executions.Load())
	}
	repaired.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := host.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if acknowledgements.Load() < 2 || executions.Load() != 2 || host.owner.jobOutcome(profile.root, str(first.Get("id"))) != nil {
		t.Fatal("acknowledgement did not recover independently of execution", acknowledgements.Load(), executions.Load())
	}
}

func TestJobHostForegroundReplyTimeoutKeepsTheCompletedOutcome(t *testing.T) {
	var executions atomic.Int32
	var repaired atomic.Bool
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Already completed"), nil
		},
		Publish: func(context.Context, *Object) error {
			if !repaired.Load() {
				return errors.New("reply listener is temporarily unavailable")
			}
			return nil
		},
	}, 1)
	job := enqueueExecution(t, profile, executionInput("reply timeout"))
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(job.Get("id")), "succeeded")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := profile.Wait(ctx, str(job.Get("id"))); err == nil || !strings.Contains(err.Error(), "Do not submit a duplicate") {
		t.Fatal("reply timeout lost its useful recovery instruction", err)
	}
	repaired.Store(true)
	result := awaitExecution(t, profile, str(job.Get("id")))
	if obj(result.Get("result")).Get("text") != "Already completed" || executions.Load() != 1 {
		t.Fatal("reply recovery repeated or discarded the completed action", result, executions.Load())
	}
}

// A new admission can arrive after a tick took its queue snapshot but while it
// is still publishing an older result. The requested tick must survive that
// overlap even when no periodic supervisor has been started.
func TestJobTickDoesNotLoseAnAdmissionDuringAnotherResultsDelivery(t *testing.T) {
	entered, release, executed := make(chan struct{}), make(chan struct{}), make(chan struct{}, 1)
	var unblock sync.Once
	defer func() { unblock.Do(func() { close(release) }) }()
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executed <- struct{}{}
			return New("ok", true, "text", "New result"), nil
		},
		Deliver: func(_ context.Context, job *Object) (bool, error) {
			if job.Get("callId") == "older" {
				close(entered)
				<-release
				return true, nil
			}
			return false, nil
		},
	}, 8)
	old := enqueueExecution(t, profile, executionInput("older"))
	if _, err := profile.call("complete", old.Get("id"), New("ok", true, "text", "Older result")); err != nil {
		t.Fatal(err)
	}
	first := make(chan error, 1)
	go func() { first <- profile.Tick() }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("older delivery did not reach controlled boundary")
	}
	enqueueExecution(t, profile, executionInput("newer"))
	// Tick remains nonblocking while another result is being published.
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	unblock.Do(func() { close(release) })
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	select {
	case <-executed:
	case <-time.After(time.Second):
		t.Fatal("new admission lost its only scheduling wake")
	}
}
