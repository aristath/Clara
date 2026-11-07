package conversations

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func supervisionFixture(t *testing.T, effects JobEffects, configured func(context.Context) ([]any, error)) (*JobHost, *JobExecutor, string, func()) {
	t.Helper()
	directory := t.TempDir()
	chats := filepath.Join(directory, "user-1", "chats")
	if _, err := Write(chats, testChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	host := NewJobHost(&Owner{}, effects, New("initializing", true), 8)
	profile, err := host.Profile("user-1", filepath.Join(directory, "user-1", "actions"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	start := make(chan struct{})
	t.Cleanup(func() {
		cancel()
		<-done
		stop, timeout := context.WithTimeout(context.Background(), 5*time.Second)
		defer timeout()
		if err := host.Stop(stop); err != nil {
			t.Error(err)
		}
		for _, user := range []string{"user-1", "orphan"} {
			if _, err := Run(New("op", "job", "method", "close", "root", filepath.Join(directory, user, "actions"))); err != nil {
				t.Error(err)
			}
		}
	})
	// Accepted rows can precede discovery, just as they can after a restart.
	go func() {
		select {
		case <-ctx.Done():
			close(done)
		case <-start:
			host.Run(ctx, directory, configured)
			close(done)
		}
	}()
	return host, profile, directory, sync.OnceFunc(func() { close(start) })
}

func TestJobHostSupervisionFindsAnUnlistedProfilesPendingLease(t *testing.T) {
	var executions atomic.Int32
	host, profile, directory, start := supervisionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Should remain queued"), nil
		},
		Poll: func(context.Context, *Object) (*Object, error) { return nil, nil },
	}, func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	if _, err := Write(filepath.Join(directory, "orphan", "chats"), testChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	orphanRoot := filepath.Join(directory, "orphan", "actions")
	input := executionInput("orphan").Merge(New("name", "video_render", "resources", []any{"host:gpu"}))
	obj(input.Get("owner")).Set("userId", "orphan")
	orphan := obj(jobTestValue(t, orphanRoot, "create", input))
	jobTestValue(t, orphanRoot, "claim", orphan.Get("id"))
	jobTestValue(t, orphanRoot, "pending", orphan.Get("id"), []any{New("kind", "video", "id", "accepted remote")}, New("ok", true, "text", "Accepted"))
	waiting := enqueueExecution(t, profile, executionInput("waiting").Merge(New("resources", []any{"host:gpu"})))
	start()
	deadline := time.Now().Add(2 * time.Second)
	for {
		host.mu.Lock()
		ready := !host.initializing && len(host.profiles) == 2
		host.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("unlisted profile was not discovered")
		}
		time.Sleep(time.Millisecond)
	}
	executionStatus(t, profile, str(waiting.Get("id")), "queued")
	if executions.Load() != 0 {
		t.Fatal("discovery released the pending profile's resource")
	}
}

func TestJobHostProfileRecoveryKeepsIndependentWorkRunnable(t *testing.T) {
	var configured atomic.Bool
	var executions, continuations atomic.Int32
	_, profile, _, start := supervisionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "Completed"), nil
		},
		Continue: func(context.Context, string) error { continuations.Add(1); return nil },
	}, func(context.Context) ([]any, error) {
		if !configured.Load() {
			return nil, errors.New("Profile registry is temporarily unavailable")
		}
		return []any{"user-1"}, nil
	})
	waiting := enqueueExecution(t, profile, executionInput("resource").Merge(New("resources", []any{"host:filesystem"})))
	healthy := enqueueExecution(t, profile, executionInput("healthy"))
	start()
	executionStatus(t, profile, str(healthy.Get("id")), "succeeded")
	executionStatus(t, profile, str(waiting.Get("id")), "queued")
	if executions.Load() != 1 {
		t.Fatal("failed discovery admitted a resource action or blocked independent work")
	}
	configured.Store(true)
	if awaitExecution(t, profile, str(waiting.Get("id"))).Get("status") != "succeeded" || executions.Load() != 2 {
		t.Fatal("profile discovery did not recover")
	}
	deadline := time.Now().Add(2 * time.Second)
	for continuations.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("supervision did not wake the existing continuation owner")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestJobHostDiscoveryAdoptsRunningLeasesBeforeOpeningAdmission(t *testing.T) {
	held, attached := make(chan struct{}), make(chan struct{}, 1)
	release := sync.OnceFunc(func() { close(held) })
	var executions atomic.Int32
	host, profile, directory, start := supervisionFixture(t, JobEffects{
		Adopt: func(_ context.Context, job *Object) (bool, error) { return job.Get("callId") == "accepted", nil },
		Execute: func(_ context.Context, job *Object) (any, error) {
			if job.Get("callId") == "accepted" {
				attached <- struct{}{}
				<-held
				return New("ok", true, "text", "Original result"), nil
			}
			executions.Add(1)
			return New("ok", true, "text", "Next action"), nil
		},
	}, func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	// Release before the fixture's host drain, including when an assertion fails.
	t.Cleanup(release)
	if _, err := Write(filepath.Join(directory, "orphan", "chats"), testChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	orphan, err := host.Profile("orphan", filepath.Join(directory, "orphan", "actions"))
	if err != nil {
		t.Fatal(err)
	}
	input := executionInput("accepted").Merge(New("resources", []any{"host:gpu"}))
	obj(input.Get("owner")).Set("userId", "orphan")
	accepted := preadmitExecution(t, orphan, enqueueExecution(t, orphan, input))
	// The previous host's in-memory lease manager is gone; only the physical
	// provider and canonical running claim survive into this discovery pass.
	host.leaseMu.Lock()
	clear(host.resources)
	host.leaseMu.Unlock()
	next := enqueueExecution(t, profile, executionInput("next").Merge(New("resources", []any{"host:gpu"})))
	start()
	executionStarted(t, attached)
	deadline := time.Now().Add(2 * time.Second)
	for {
		host.mu.Lock()
		ready := !host.initializing
		host.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("discovery did not finish")
		}
		time.Sleep(time.Millisecond)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, str(next.Get("id")), "queued")
	if executions.Load() != 0 {
		t.Fatal("a profile acquired another profile's surviving physical lease")
	}
	release()
	if awaitExecution(t, orphan, str(accepted.Get("id"))).Get("status") != "succeeded" || awaitExecution(t, profile, str(next.Get("id"))).Get("status") != "succeeded" {
		t.Fatal("adopted execution did not release its resource after settlement")
	}
}
