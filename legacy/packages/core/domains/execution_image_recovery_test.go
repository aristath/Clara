package domains

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
)

func TestImageAPIClientCancelsUnknownSubmissionBeforeLateAdmission(t *testing.T) {
	f := newImageRenderFixture(t)
	if err := f.x.cancelImages(t.Context(), f.job); err != nil {
		t.Fatal(err)
	}
	if result := f.render(t); result.Get("ok") != false || objectValue(result.Get("data")).Get("cancelled") != true || f.submits != 0 {
		t.Fatal("Cancellation allowed a late submission", result, f.submits)
	}
}
func TestImageAPIClientCancellationRetainsCompletedOutput(t *testing.T) {
	f := newImageRenderFixture(t)
	f.status = "running"
	f.render(t)
	// The app can complete just before it receives cancellation. Its durable
	// successful result wins over an attempted cancellation.
	f.setStatus("succeeded")
	if err := f.x.cancelImages(t.Context(), f.job); err != nil {
		t.Fatal(err)
	}
	result, err := f.x.pollImage(t.Context(), f.job)
	if err != nil || result.Get("ok") != true || f.submits != 1 || f.cancels != 1 {
		t.Fatal(result, err, f.submits, f.cancels)
	}
}
func TestImageAPIClientRecoveredRuntimeObservesOriginalPendingJob(t *testing.T) {
	f := newImageRenderFixture(t)
	f.status = "running"
	f.render(t)
	// Replace the execution runtime while retaining the canonical job store and
	// checkpoint. Polling must observe the original remote ID and publish once.
	replacement := &executionRuntime{handler: f.x.handler, host: f.x.host, node: f.x.node}
	f.setStatus("succeeded")
	result, err := replacement.pollImage(t.Context(), f.job)
	if err != nil || result.Get("ok") != true || f.submits != 1 || f.links != 1 {
		t.Fatal(result, err, f.submits, f.links)
	}
}
func TestImageAPIClientFreshCancelledCallDoesNotSubmit(t *testing.T) {
	f := newImageRenderFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := f.x.renderImage(ctx, f.job); err == nil || f.submits != 0 {
		t.Fatal("Cancelled request was submitted", err, f.submits)
	}
}

func TestImageRetainedOutputCannotMoveToAnotherApplication(t *testing.T) {
	f := newImageRenderFixture(t)
	f.render(t)
	var requests atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer other.Close()
	configureImageClient(t, f.x.handler.root, other.URL)
	var unavailable *conversations.JobStorageError
	if result, err := f.x.pollImage(t.Context(), f.job); !errors.As(err, &unavailable) || result != nil || !strings.Contains(err.Error(), "original image application") {
		t.Fatal("Retained output was rebound to another application", result, err)
	}
	if requests.Load() != 0 || f.submits != 1 || f.links != 1 || f.displays != 1 {
		t.Fatal("Recovery repeated or redirected an accepted effect", requests.Load(), f.submits, f.links, f.displays)
	}
	configureImageClient(t, f.x.handler.root, f.upstream.URL)
	if result, err := f.x.pollImage(t.Context(), f.job); err != nil || result.Get("ok") != true || f.submits != 1 || f.links != 1 || f.displays != 1 {
		t.Fatal("Restoring the original service lost its result", result, err)
	}
}

func TestImageReferenceCleanupDoesNotExecuteFromDamagedIntent(t *testing.T) {
	f := newImageRenderFixture(t)
	var deletes atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete || r.URL.Path != "/api/links/original-link" {
			t.Error("Cleanup changed its original target", r.Method, r.URL.Path)
		}
		deletes.Add(1)
		w.Write([]byte(`{"ok":true}`))
	}))
	defer provider.Close()
	configureImageClient(t, f.x.handler.root, provider.URL)
	target := media.Backend{Kind: "image-reference", ID: "original-link"}
	if err := f.x.deleteBackend(t.Context(), f.job, target, true); err == nil || !strings.Contains(err.Error(), "restore its canonical intent") || deletes.Load() != 0 {
		t.Fatal("Damaged progress authorized fresh cleanup", err, deletes.Load())
	}
	if err := f.x.deleteBackend(t.Context(), f.job, target, false); err != nil || deletes.Load() != 1 {
		t.Fatal("Healthy canonical cleanup did not recover", err, deletes.Load())
	}
}

func TestImageSourceCancellationKeepsItsOriginalCause(t *testing.T) {
	f := newImageRenderFixture(t)
	f.render(t)
	cause := errors.New("original source cancellation")
	ctx, cancel := context.WithCancelCause(t.Context())
	cancel(cause)
	if _, _, err := f.x.handler.imageSource(ctx, "user-1", stringValue(f.job.Get("id"))); !errors.Is(err, cause) {
		t.Fatal("Source cancellation became a storage retry", err)
	}
	if f.submits != 1 || f.links != 1 {
		t.Fatal("Source cancellation repeated image work", f.submits, f.links)
	}
}
