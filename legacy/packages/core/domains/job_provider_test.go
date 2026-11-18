package domains

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobProviderPreservesShutdownAsDistinctFromUserCancellation(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(map[bool]string{false: "user", true: "shutdown"}[shutdown], func(t *testing.T) {
			ctx, cancel := context.WithCancelCause(context.Background())
			defer cancel(nil)
			starts, stops := 0, 0
			h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "domainObservations" {
					return j.New("active", []any{}), nil
				}
				if action != "jobProvider" || user != "user-1" {
					return nil, errors.New("unexpected physical callback")
				}
				q := objectValue(args)
				switch q.Get("command") {
				case "status":
					return j.New("host", "test-provider", "status", "missing"), nil
				case "start":
					starts++
					if shutdown {
						cancel(conversations.ErrJobShutdown)
					} else {
						cancel(context.Canceled)
					}
					return j.New("host", "test-provider", "status", "running"), nil
				case "cancel":
					stops++
					if q.Get("shutdown") != shutdown {
						t.Fatal("physical cancellation lost its shutdown cause", string(j.Encode(q)))
					}
					return j.New("host", "test-provider", "status", "done", "receipt", "original", "value", "Saved output"), nil
				default:
					return nil, errors.New("unexpected physical operation")
				}
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "test-provider"))
			if err != nil {
				t.Fatal(err)
			}
			job := j.New("id", "original", "owner", j.New("userId", "user-1"))
			reply, err := x.waitProvider(ctx, job, "tool-effect:tool-playbook:0", j.New("job", job))
			if err != nil || reply.Get("value") != "Saved output" || starts != 1 || stops != 1 {
				t.Fatal("cancellation lost or repeated accepted output", string(j.Encode(reply)), err, starts, stops)
			}
		})
	}
}

// A pending backend observation must not freeze the next poll. Once terminal,
// the canonical pending job retains its receipt before publication.
func TestNativeVideoDeferredObservationCanAdvance(t *testing.T) {
	var observations atomic.Int32
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/jobs/accepted-video" {
			t.Error("Polling resubmitted an action", r.Method, r.URL.Path)
		}
		status := "running"
		if observations.Add(1) > 1 {
			status = "failed"
		}
		jsonResponse(w, 200, j.New("id", "accepted-video", "status", status, "error", "Controlled provider failure"))
	})
	if _, err := f.x.jobCall("user-1", "claim", f.job.Get("id")); err != nil {
		t.Fatal(err)
	}
	_, err := f.x.jobCall("user-1", "pending", f.job.Get("id"), []any{j.New("kind", "video", "id", "accepted-video")}, j.New("ok", true, "text", "Accepted"))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := f.x.jobCall("user-1", "get", f.job.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	job := objectValue(raw)
	first, err := f.x.effects().Poll(t.Context(), job)
	if err != nil || first != nil {
		t.Fatal("Deferred observation changed", first, err)
	}
	second, err := f.x.effects().Poll(t.Context(), job)
	if err != nil || second.Get("ok") != false || observations.Load() != 2 {
		t.Fatal("Next observation lost the terminal result", second, err, observations.Load())
	}
	current, err := f.x.jobCall("user-1", "get", job.Get("id"))
	if err != nil {
		t.Fatal(err)
	}
	receipt := objectValue(objectValue(values(objectValue(current).Get("external"))[0]).Get("metadata")).Get("receipt")
	if objectValue(receipt).Get("status") != "failed" {
		t.Fatal("Accepted completion was lost before publication", current)
	}
	third, err := f.x.effects().Poll(t.Context(), objectValue(current))
	if err != nil || !j.DeepEqual(second, third) || observations.Load() != 2 {
		t.Fatal("Retained completion contacted the backend again", third, err, observations.Load())
	}
}
