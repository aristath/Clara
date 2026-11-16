package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExecutionOwnerHandsOffANewProviderLifetimeAndRejectsStaleRequests(t *testing.T) {
	var current atomic.Value
	current.Store("original")
	h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "jobProvider" {
			return j.New("host", current.Load(), "calls", []any{}), nil
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	ctx := context.Background()
	original, err := h.executionOwner(ctx, j.New("executionHost", "original"))
	if err != nil {
		t.Fatal(err)
	}
	current.Store("replacement")
	results := make(chan *executionRuntime, 2)
	failures := make(chan error, 2)
	for range 2 {
		go func() {
			next, err := h.executionOwner(ctx, j.New("executionHost", "replacement"))
			results <- next
			failures <- err
		}()
	}
	first, second := <-results, <-results
	if err, other := <-failures, <-failures; err != nil || other != nil || first == nil || first != second || first == original {
		t.Fatal("replacement did not acquire one execution authority", err, other)
	}
	if err := original.host.Wait(ctx); !errors.Is(err, conversations.ErrJobDetached) {
		t.Fatal("old supervisor remained authoritative", err)
	}
	if _, err := h.executionOwner(ctx, j.New("executionHost", "original")); err == nil {
		t.Fatal("a stale request reclaimed the original lifetime")
	}
	if next, err := h.executionOwner(ctx, j.New("executionHost", "replacement")); err != nil || next != first {
		t.Fatal("stale request disturbed the live execution authority", next, err)
	}
}

func TestExecutionStopRetainsTheFinalCheckpointBeforeTheListenerCloses(t *testing.T) {
	unavailable, closed := true, false
	mirrors, lateCalls := 0, 0
	var mirrored *j.Object
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "users", "user-1"), 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if closed {
			lateCalls++
			return nil, errors.New("Provider listener is closed")
		}
		if action == "jobProvider" {
			return j.New("host", "stop-test", "calls", []any{}), nil
		}
		if checkpoint := objectValue(objectValue(args).Get("conversation")); checkpoint != nil {
			mirrors++
			if unavailable {
				return nil, errors.New("Checkpoint publication unavailable")
			}
			mirrored = checkpoint.Copy()
		}
		return j.New("active", []any{}), nil
	})
	t.Cleanup(func() { unavailable, closed = false, false; h.Close() })
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	stop := j.New("command", "stop", "user", "user-1", "executionHost", "stop-test")
	first := h.executionCall(context.Background(), stop)
	if first.Get("error") == nil || first.Get("retryable") != true || mirrors != 1 {
		t.Fatal("stop acknowledged before its final checkpoint was retained", first, mirrors)
	}
	unavailable = false
	second := h.executionCall(context.Background(), stop)
	if second.Get("error") != nil || second.Get("result") != true || mirrors != 2 || mirrored.Get("version") != h.conversations.Checkpoint().Get("version") {
		t.Fatal("stop did not recover its final checkpoint", second, mirrors, mirrored)
	}
	closed = true
	if err := h.DetachExecution(context.Background()); err != nil || lateCalls != 0 {
		t.Fatal("drained execution still required its closed callback listener", err, lateCalls)
	}
}
