package domains

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookRetentionProtectsCanonicalPendingJobsAndCompletedCalls(t *testing.T) {
	var protected []any
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "playbookPrune" {
			t.Fatal("Unexpected callback", action)
		}
		q := objectValue(args)
		if q.Get("now") != float64(123) {
			t.Fatal("Retention lost the requested clock", q)
		}
		protected = values(q.Get("protectedIds"))
		return float64(2), nil
	})
	defer h.Close()
	expected := []string{}
	for i, user := range []string{"user-1", "clara"} {
		completed := []string{"11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"}[i]
		if err := os.MkdirAll(filepath.Join(h.root, "users", user), 0700); err != nil {
			t.Fatal(err)
		}
		value, err := h.jobCall(user, "create", j.New("name", "image_render", "callId", "test", "args", j.New(), "resources", []any{}, "dependencies", []any{}, "owner", j.New("userId", user, "runId", user+"-run", "parentJobId", user+"-parent", "workspace", h.root)))
		if err != nil {
			t.Fatal(err)
		}
		job := objectValue(value)
		id := stringValue(job.Get("id"))

		path := filepath.Join(h.root, "users", user, "actions", id+".md")
		original, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		blocks, err := conversations.Blocks(string(original))
		if err != nil {
			t.Fatal(err)
		}
		block := objectValue(blocks[0])
		action, err := conversations.ParseAction(objectValue(block.Get("metadata")), stringValue(block.Get("body")))
		if err != nil {
			t.Fatal(err)
		}
		objectValue(action.Get("meta")).Set("callOutcomeIds", []any{completed})
		body, err := conversations.SerializeAction(id, action)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}

		expected = append(expected, id, user+"-run", user+"-parent", completed)
	}
	result, err := h.cleanupPlaybookHistory(t.Context(), 123)
	if err != nil || result != float64(2) {
		t.Fatal(result, err)
	}
	for _, id := range expected {
		if !slices.Contains(protected, any(id)) {
			t.Fatal("Pruning lost a pending job or accepted child reference", id, protected)
		}
	}
}

func TestPlaybookRetentionSchedulesAndRecoversWithoutNodeTimers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls atomic.Int64
		h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
			if action != "playbookPrune" {
				t.Fatal("Unexpected callback", action)
			}
			calls.Add(1)
			return float64(0), nil
		})
		defer h.Close()
		users := filepath.Join(h.root, "users")
		if err := os.MkdirAll(users, 0700); err != nil {
			t.Fatal(err)
		}
		h.startPlaybookCleanup()
		h.startPlaybookCleanup()
		synctest.Wait()
		if calls.Load() != 1 {
			t.Fatal("Startup was skipped or scheduled twice", calls.Load())
		}
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		if calls.Load() != 2 {
			t.Fatal("Five-minute retention did not run", calls.Load())
		}
		if err := os.Rename(users, users+".held"); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		if calls.Load() != 2 {
			t.Fatal("Missing user inventory reached destructive pruning", calls.Load())
		}
		if err := os.Rename(users+".held", users); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		if calls.Load() != 3 {
			t.Fatal("Repaired retention did not resume", calls.Load())
		}
		h.stopPlaybookCleanup()
		h.startPlaybookCleanup()
		time.Sleep(10 * time.Minute)
		synctest.Wait()
		if calls.Load() != 3 {
			t.Fatal("Shutdown allowed later startup to resurrect retention", calls.Load())
		}
	})
}

func TestPlaybookRetentionCannotStartAfterShutdown(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	h.stopPlaybookCleanup()
	h.startPlaybookCleanup()
	if h.historyCleanupDone != nil {
		t.Fatal("Delayed startup launched retention after shutdown")
	}
	h.Close()
}

func TestPlaybookRetentionRestoresSurvivingApplicationReadiness(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls atomic.Int64
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "users"), 0700); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			h := New(root, t.TempDir(), "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
				switch action {
				case "domainObservations":
					return j.New("playbookCleanupReady", true, "active", []any{}), nil
				case "playbookPrune":
					calls.Add(1)
					return float64(0), nil
				default:
					t.Fatal("Unexpected callback", action)
					return nil, nil
				}
			})
			if err := h.restoreObservations(t.Context()); err != nil {
				t.Fatal(err)
			}
			synctest.Wait()
			h.Close()
		}
		if calls.Load() != 2 {
			t.Fatal("Core replacement forgot the surviving application's ready supervisor", calls.Load())
		}
	})
}
