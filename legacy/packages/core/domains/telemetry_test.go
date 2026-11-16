package domains

import (
	"context"

	"testing"

	telemetry "github.com/aristath/go-system-telemetry"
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
	if _, err := h.telemetry.Call("start", "", telemetry.Config{}); err != nil {
		t.Fatal(err)
	}
	value, err := h.systemMetrics(context.Background(), "user-1")
	if err != nil || objectValue(value).Get("subconsciousActive") != true {
		t.Fatal(value, err)
	}
	// This app root intentionally has no runtime.json. The configured native
	// sampler already owns its settings and keeps useful reads working.
	value, err = h.systemMetrics(context.Background(), "user-1")
	if err != nil || objectValue(value).Get("sampledAt") == nil {
		t.Fatalf("Initialized sampler required configuration again: %v %v", value, err)
	}
}
