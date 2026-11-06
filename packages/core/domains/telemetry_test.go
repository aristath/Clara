package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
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

func TestMetricsActivityRetainsTheTSPredecessorSampleBoundary(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "system-telemetry", "testdata", "predecessor.json"))
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	sample := objectValue(objectValue(value).Get("samples").([]any)[0]).Get("value").(*j.Object)
	h := New(t.TempDir(), "", "user-1", nil)
	defer h.Close()
	active, calls := true, 0
	activity := func() (bool, error) { calls++; return active, nil }
	check := func(input *j.Object, expected bool) {
		t.Helper()
		result, err := h.metricsProjection(input.Copy(), activity)
		want := input.Copy()
		want.Set("subconsciousActive", expected)
		if err != nil || string(j.Encode(result)) != string(j.Encode(want)) {
			t.Fatalf("Sample changed: %s %v", j.Encode(result), err)
		}
	}
	check(sample, true)
	active = false
	check(sample, true)
	if calls != 1 {
		t.Fatalf("Activity was sampled %d times for one native sample", calls)
	}
	next := sample.Copy()
	next.Set("sampledAt", sample.Get("sampledAt").(float64)+2000)
	check(next, false)
	next.Set("sampledAt", next.Get("sampledAt").(float64)+2000)
	if _, err := h.metricsProjection(next, func() (bool, error) { return false, errors.New("execution host unavailable") }); err == nil {
		t.Fatal("Missing activity became authoritative false")
	}
	check(next, false)
	if calls != 3 {
		t.Fatal("Failed activity observation prevented a useful retry")
	}
}
