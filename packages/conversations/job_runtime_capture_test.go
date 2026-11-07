package conversations

import (
	"context"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func runtimeSnapshot(t *testing.T, profile *JobExecutor) []any {
	t.Helper()
	rows, err := profile.call("listMetadata")
	if err != nil {
		t.Fatal(err)
	}
	result := []any{}
	for _, item := range arr(rows) {
		job := obj(item)
		output, err := profile.call("getResult", job.Get("id"))
		if err != nil {
			t.Fatal(err)
		}
		result = append(result, New("callId", job.Get("callId"), "status", job.Get("status"), "cancelRequested", job.Get("cancelRequested"), "external", job.Get("external"), "result", output))
	}
	return result
}

func TestJobHostTypeScriptRuntimeCaptures(t *testing.T) {
	bytes, err := os.ReadFile("testdata/job-runtime-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(decoded)
	compare := func(t *testing.T, key string, value *Object) {
		t.Helper()
		if !j.DeepEqual(value, fixture.Get(key)) {
			t.Fatalf("native %s capture differs:\n%s\npredecessor:\n%s", key, Encode(value), Encode(fixture.Get(key)))
		}
	}
	t.Run("concurrency", func(t *testing.T) {
		held := map[string]chan struct{}{"first": make(chan struct{}), "second": make(chan struct{}), "independent": make(chan struct{})}
		releases := map[string]func(){}
		for key, channel := range held {
			release := sync.OnceFunc(func() { close(channel) })
			releases[key] = release
			t.Cleanup(release)
		}
		started := make(chan string, 3)
		_, profile := executionFixture(t, JobEffects{Execute: func(_ context.Context, job *Object) (any, error) {
			call := str(job.Get("callId"))
			started <- call
			<-held[call]
			return New("ok", true, "text", "completed"), nil
		}}, 2)
		jobs := []*Object{}
		for _, call := range []string{"first", "second", "independent"} {
			input := executionInput(call)
			if call != "independent" {
				input.Set("resources", []any{"capture:browser"})
			}
			jobs = append(jobs, enqueueExecution(t, profile, input))
		}
		if err := profile.Tick(); err != nil {
			t.Fatal(err)
		}
		events := []any{<-started, <-started}
		initial := runtimeSnapshot(t, profile)
		releases["first"]()
		events = append(events, <-started)
		released := runtimeSnapshot(t, profile)
		releases["second"]()
		releases["independent"]()
		for _, job := range jobs {
			awaitExecution(t, profile, str(job.Get("id")))
		}
		// Both callbacks are admitted concurrently. The production TS backend
		// awaited settings/authorization before its physical call too; the old
		// harness's synchronous callback prefix was not physical FIFO delivery.
		// Preserve exact queue states and the resource-dependent start order.
		if !((events[0] == "first" && events[1] == "independent") || (events[0] == "independent" && events[1] == "first")) || events[2] != "second" {
			t.Fatal("concurrent work or resource-dependent order changed", string(Encode(events)))
		}
		expected := obj(fixture.Get("concurrency")).Without("events")
		observed := New("started", initial, "released", released, "finished", runtimeSnapshot(t, profile))
		if !j.DeepEqual(observed, expected) {
			t.Fatalf("native queue states differ: %s; predecessor: %s", Encode(observed), Encode(expected))
		}
	})
	t.Run("crossProfile", func(t *testing.T) {
		held, started := make(chan struct{}), make(chan struct{}, 2)
		release := sync.OnceFunc(func() { close(held) })
		t.Cleanup(release)
		events := []any{}
		var mu sync.Mutex
		host, first := executionFixture(t, JobEffects{Execute: func(_ context.Context, job *Object) (any, error) {
			call := job.Get("callId")
			mu.Lock()
			events = append(events, call)
			mu.Unlock()
			started <- struct{}{}
			if call == "first" {
				<-held
				return New("ok", true, "text", "completed"), nil
			}
			return New("ok", true, "text", "second"), nil
		}}, 8)
		second, err := host.Profile("user-1", jobTestRoot(t))
		if err != nil {
			t.Fatal(err)
		}
		a := enqueueExecution(t, first, executionInput("first").Merge(New("resources", []any{"capture:shared-gpu"})))
		b := enqueueExecution(t, second, executionInput("second").Merge(New("resources", []any{"capture:shared-gpu"})))
		if err := first.Tick(); err != nil {
			t.Fatal(err)
		}
		executionStarted(t, started)
		if err := second.Tick(); err != nil {
			t.Fatal(err)
		}
		blocked := runtimeSnapshot(t, second)
		release()
		awaitExecution(t, first, str(a.Get("id")))
		awaitExecution(t, second, str(b.Get("id")))
		mu.Lock()
		observed := append([]any{}, events...)
		mu.Unlock()
		compare(t, "crossProfile", New("events", observed, "blocked", blocked, "finished", runtimeSnapshot(t, second)))
	})
	t.Run("polling", func(t *testing.T) {
		var executions, polls atomic.Int32
		host, profile := executionFixture(t, JobEffects{
			Execute: func(context.Context, *Object) (any, error) {
				executions.Add(1)
				return New("ok", true, "text", "accepted", "data", New("video_job_id", "remote")), nil
			},
			Poll: func(context.Context, *Object) (*Object, error) {
				if polls.Add(1) == 1 {
					return nil, nil
				}
				return New("ok", true, "text", "remote completed"), nil
			},
		}, 8)
		job := enqueueExecution(t, profile, executionInput("video").Merge(New("name", "video_render", "resources", []any{"capture:video"})))
		id := str(job.Get("id"))
		deadline := time.Now().Add(2 * time.Second)
		for {
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			host.mu.Lock()
			deferred := profile.polls[id] != 0 && profile.active[id] == nil
			host.mu.Unlock()
			if deferred {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("accepted video did not retain its observation deadline")
			}
			time.Sleep(time.Millisecond)
		}
		pending := runtimeSnapshot(t, profile)
		if err := profile.Tick(); err != nil {
			t.Fatal(err)
		}
		beforeDue := polls.Load()
		host.mu.Lock()
		profile.polls[id] = float64(time.Now().UnixMilli() - 1)
		host.mu.Unlock()
		awaitExecution(t, profile, id)
		// The old harness injected a custom tracker, independent of its result.
		// The real native video callback carries its handle in this existing data
		// field. Keep all captured fields and assert that additional field exactly.
		expected := obj(clone(fixture.Get("polling")))
		obj(obj(arr(expected.Get("pending"))[0]).Get("result")).Set("data", New("video_job_id", "remote"))
		observed := New("executions", float64(executions.Load()), "polls", float64(polls.Load()), "beforeDue", float64(beforeDue), "pending", pending, "finished", runtimeSnapshot(t, profile))
		if !j.DeepEqual(observed, expected) {
			t.Fatalf("native poll capture differs: %s; predecessor with actual video receipt: %s", Encode(observed), Encode(expected))
		}
	})
	t.Run("recovery", func(t *testing.T) {
		events := make(chan any, 3)
		_, profile := executionFixture(t, JobEffects{Execute: func(_ context.Context, job *Object) (any, error) {
			events <- job.Get("callId")
			return New("ok", true, "text", "resumed"), nil
		}}, 8)
		resume := enqueueExecution(t, profile, executionInput("resume").Merge(New("name", "spawn_agent")))
		unknown := enqueueExecution(t, profile, executionInput("unknown"))
		for _, job := range []*Object{resume, unknown} {
			if _, err := profile.call("claim", job.Get("id")); err != nil {
				t.Fatal(err)
			}
		}
		child := enqueueExecution(t, profile, executionInput("dependent").Merge(New("dependencies", []any{unknown.Get("id")})))
		if err := profile.Recover(); err != nil {
			t.Fatal(err)
		}
		awaitExecution(t, profile, str(resume.Get("id")))
		executionStatus(t, profile, str(child.Get("id")), "failed")
		observed := []any{}
		for len(events) > 0 {
			observed = append(observed, <-events)
		}
		compare(t, "recovery", New("events", observed, "jobs", runtimeSnapshot(t, profile)))
	})
	t.Run("cancellation", func(t *testing.T) {
		held, started := make(chan struct{}), make(chan context.Context, 1)
		release := sync.OnceFunc(func() { close(held) })
		t.Cleanup(release)
		events := []any{}
		_, profile := executionFixture(t, JobEffects{Execute: func(ctx context.Context, job *Object) (any, error) {
			events = append(events, job.Get("callId"))
			started <- ctx
			<-held
			return New("ok", true, "text", "completed"), nil
		}}, 8)
		queued := enqueueExecution(t, profile, executionInput("queued"))
		cancelled, err := profile.Cancel(context.Background(), str(queued.Get("id")))
		if err != nil {
			t.Fatal(err)
		}
		job := enqueueExecution(t, profile, executionInput("uninterruptible"))
		if err := profile.Tick(); err != nil {
			t.Fatal(err)
		}
		running := <-started
		stopped := make(chan error, 1)
		go func() { _, err := profile.Cancel(context.Background(), str(job.Get("id"))); stopped <- err }()
		select {
		case <-running.Done():
		case <-time.After(2 * time.Second):
			t.Fatal("cancellation did not reach its original callback")
		}
		release()
		if err := <-stopped; err != nil {
			t.Fatal(err)
		}
		awaitExecution(t, profile, str(job.Get("id")))
		compare(t, "cancellation", New("events", events, "queued", New("status", cancelled.Get("status"), "result", cancelled.Get("result")), "jobs", runtimeSnapshot(t, profile)))
	})
	t.Run("delivery", func(t *testing.T) {
		var executions, attempts atomic.Int32
		_, profile := executionFixture(t, JobEffects{
			Execute: func(context.Context, *Object) (any, error) {
				executions.Add(1)
				return New("ok", true, "text", "saved output"), nil
			},
			Deliver: func(context.Context, *Object) (bool, error) {
				if attempts.Add(1) == 1 {
					return false, errors.New("controlled projection failure")
				}
				return true, nil
			},
		}, 8)
		enqueueExecution(t, profile, executionInput("delivery"))
		deadline := time.Now().Add(2 * time.Second)
		for {
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			pending, err := profile.call("undelivered")
			if err == nil && len(arr(pending)) == 0 && attempts.Load() > 0 {
				compare(t, "delivery", New("executions", float64(executions.Load()), "attempts", float64(attempts.Load()), "undelivered", float64(len(arr(pending)))))
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("saved result did not recover its delivery", err)
			}
			time.Sleep(time.Millisecond)
		}
	})
}
