package domains

import (
	"context"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestInitializedTelemetrySamplesCurrentActivityAndSurvivesMissingConfiguration(t *testing.T) {
	root := t.TempDir()
	h := New(root, t.TempDir(), "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "subconsciousActivity" {
			t.Errorf("Unexpected telemetry callback: %s", action)
		}
		return true, nil
	})
	defer h.Close()
	// An older caller's pre-fetch observation must not override the current
	// execution-host fact obtained after collecting the native sample.
	reply := h.telemetryCall(context.Background(), j.New("op", "metrics", "config", j.New(), "subconsciousActive", false))
	if reply.Get("error") != nil || objectValue(reply.Get("result")).Get("subconsciousActive") != true {
		t.Fatalf("Activity sampled before metrics: %s", j.Encode(reply))
	}
	// This app root intentionally has no runtime.json. The configured native
	// sampler already owns its settings and keeps useful reads working.
	value, err := h.systemMetrics(context.Background(), "user-1")
	if err != nil || objectValue(value).Get("sampledAt") == nil {
		t.Fatalf("Initialized sampler required configuration again: %v %v", value, err)
	}
}
