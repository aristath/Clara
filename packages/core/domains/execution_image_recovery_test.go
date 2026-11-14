package domains

import (
	"context"
	"testing"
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
