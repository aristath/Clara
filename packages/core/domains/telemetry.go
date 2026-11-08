package domains

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	telemetry "github.com/aristath/go-system-telemetry"
)

func (h *Handler) telemetryConfig() (telemetry.Config, error) {
	if h.telemetry.Configured() {
		return telemetry.Config{}, nil
	}
	data, err := storage.ReadFile(filepath.Join(h.appRoot, "data", "runtime.json"))
	if err != nil {
		return telemetry.Config{}, err
	}
	var config telemetry.Config
	if err := json.Unmarshal(data, &config); err != nil {
		return config, err
	}
	config.IntelHelper = filepath.Join(h.appRoot, "scripts", "clara-intel-metrics.py")
	return config, nil
}

func (h *Handler) telemetryCall(ctx context.Context, q *j.Object) *j.Object {
	var config telemetry.Config
	if err := decode(q.Get("config"), &config); err != nil {
		return fileReply(nil, err)
	}
	value, err := h.telemetry.Call(stringValue(q.Get("op")), stringValue(q.Get("action")), config)
	if err == nil && q.Get("op") == "metrics" {
		value, err = h.sampledMetrics(ctx, h.defaultUser, value)
	}
	return fileReply(value, err)
}

// Keep activity aligned with the native sample, as in the TS predecessor.
func (h *Handler) metricsProjection(metrics *j.Object, activity func() (bool, error)) (*j.Object, error) {
	h.metricsMu.Lock()
	defer h.metricsMu.Unlock()
	if h.metricsSample != metrics.Get("sampledAt") {
		active, err := activity()
		if err != nil {
			return nil, err
		}
		h.metricsSample, h.metricsActivity = metrics.Get("sampledAt"), active
	}
	metrics.Set("subconsciousActive", h.metricsActivity)
	return metrics, nil
}

func (h *Handler) systemMetrics(ctx context.Context, user string) (any, error) {
	config, err := h.telemetryConfig()
	if err != nil {
		return nil, err
	}
	var metrics, power any
	var metricErr error
	var jobs sync.WaitGroup
	jobs.Add(2)
	go func() { defer jobs.Done(); metrics, metricErr = h.telemetry.Call("metrics", "", config) }()
	go func() { defer jobs.Done(); power, _ = h.telemetry.Call("power", "status", config) }()
	jobs.Wait()
	if metricErr != nil {
		return nil, metricErr
	}
	result, err := h.sampledMetrics(ctx, user, metrics)
	if err != nil {
		return nil, err
	}
	result.Set("gpuPower", orderedMedia(power))
	return result, nil
}

func (h *Handler) sampledMetrics(ctx context.Context, user string, metrics any) (*j.Object, error) {
	return h.metricsProjection(wireObject(metrics), func() (bool, error) {
		value, err := h.callback(ctx, "subconsciousActivity", user, nil)
		return value == true || h.backgroundModels.Load() > 0, err
	})
}
