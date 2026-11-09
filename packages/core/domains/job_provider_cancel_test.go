package domains

import (
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeVideoCancellationRetiresRejectionsAndKeepsAcceptedOrUncertainStops(t *testing.T) {
	for _, uncertain := range []bool{false, true} {
		t.Run(map[bool]string{false: "rejected", true: "uncertain"}[uncertain], func(t *testing.T) {
			var posts atomic.Int32
			var settled atomic.Bool
			f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					status := "running"
					if settled.Load() {
						status = "cancelled"
					}
					jsonResponse(w, 200, j.New("id", "accepted-video", "status", status))
					return
				}
				if r.Method != "POST" || r.URL.Path != "/jobs/accepted-video/cancel" {
					t.Error("Unexpected cancellation", r.Method, r.URL.Path)
				}
				if posts.Add(1) == 1 {
					if uncertain {
						connection, _, err := w.(http.Hijacker).Hijack()
						if err != nil {
							t.Error(err)
							return
						}
						connection.Close()
						return
					}
					jsonResponse(w, 503, j.New("error", "Temporarily unavailable"))
					return
				}
				jsonResponse(w, 200, j.New("ok", true))
			})
			if _, err := f.x.jobCall("user-1", "claim", f.job.Get("id")); err != nil {
				t.Fatal(err)
			}
			if _, err := f.x.jobCall("user-1", "pending", f.job.Get("id"), []any{j.New("kind", "video", "id", "accepted-video")}, j.New("ok", true, "text", "Accepted")); err != nil {
				t.Fatal(err)
			}
			raw, err := f.x.jobCall("user-1", "get", f.job.Get("id"))
			if err != nil {
				t.Fatal(err)
			}
			job := objectValue(raw)
			if err := f.x.effects().Cancel(t.Context(), job); err == nil {
				t.Fatal("Provider failure was hidden")
			}
			// The replacement has no local cancellation state. Canonical receipts must
			// prevent repeats independently of a surviving Go invocation or Node cache.
			replacement := &executionRuntime{handler: f.x.handler, host: f.x.host, node: f.x.node}
			if uncertain {
				var unknown *conversations.JobOutcomeUnknown
				if err := replacement.effects().Cancel(t.Context(), job); !errors.As(err, &unknown) || posts.Load() != 1 {
					t.Fatal("Uncertain stop was repeated", err, posts.Load())
				}
				settled.Store(true)
				if err := replacement.effects().Cancel(t.Context(), job); err != nil || posts.Load() != 1 {
					t.Fatal("Original stop did not reconcile", err, posts.Load())
				}
			} else {
				if err := replacement.effects().Cancel(t.Context(), job); err != nil {
					t.Fatal("Rejected stop could not recover", err)
				}
				var workers sync.WaitGroup
				for range 8 {
					workers.Go(func() {
						if err := replacement.effects().Cancel(t.Context(), job); err != nil {
							t.Error(err)
						}
					})
				}
				workers.Wait()
				if posts.Load() != 2 {
					t.Fatal("Accepted stop was repeated", posts.Load())
				}
			}
		})
	}
}

func TestNativeVideoCancellationDoesNotOverwriteConcurrentPublication(t *testing.T) {
	for _, publication := range []bool{false, true} {
		t.Run(fmt.Sprintf("publication=%t", publication), func(t *testing.T) {
			nativeVideoConcurrentCancellation(t, publication)
		})
	}
}

func nativeVideoConcurrentCancellation(t *testing.T, publication bool) {
	entered, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	defer unblock()
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			jsonResponse(w, 200, j.New("id", r.URL.Path[len("/jobs/"):], "status", "running"))
			return
		}
		if r.Method != "POST" {
			t.Error("Unexpected request", r.Method, r.URL.Path)
		}
		close(entered)
		<-release
		jsonResponse(w, 200, j.New("ok", true))
	})
	id := f.job.Get("id")
	f.job.Set("external", []any{j.New("kind", "video", "id", id)})
	initial := j.New("input", j.New("id", id, "source", "frozen bytes"))
	if publication {
		initial = j.New("accepted", true)
	}
	if _, err := f.x.jobCall("user-1", "saveCheckpoint", id, j.New("video-submission.json", initial)); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan error, 1)
	go func() { stopped <- f.x.cancelVideos(t.Context(), f.job) }()
	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatal("Cancellation did not reach controlled backend")
	}
	var result *j.Object
	var err error
	if publication {
		result, err = f.x.completeVideo(t.Context(), f.job, videoOutputFixture(t, stringValue(id)), j.New())
		if err != nil || result.Get("ok") != true {
			t.Fatal(result, err)
		}
	} else {
		result, err = f.x.pollVideo(t.Context(), f.job)
		if err != nil || result != nil {
			t.Fatal(result, err)
		}
	}
	unblock()
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	raw, err := f.x.jobCall("user-1", "readCheckpoint", id, "video-submission.json")
	checkpoint := objectValue(raw)
	if err != nil || publication && (objectValue(checkpoint.Get("assets")).Get("video") != objectValue(result.Get("data")).Get("asset_id") || objectValue(checkpoint.Get("assets")).Get("thumbnail") != objectValue(result.Get("data")).Get("thumbnail_asset_id")) || objectValue(checkpoint.Get("cancellations")).Get(stringValue(id)) != "confirmed" || checkpoint.Get("accepted") != true || checkpoint.Has("input") {
		t.Fatal("Cancellation overwrote publication or acceptance progress", raw, result, err)
	}
}
