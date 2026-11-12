package domains

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func heartbeatEvents(t *testing.T, h *Handler, count int) []*j.Object {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		result := []*j.Object{}
		for _, value := range h.activity.recent("user-1", 0) {
			envelope := objectValue(value)
			if envelope.Get("type") == "system.heartbeat" {
				result = append(result, objectValue(envelope.Get("event")))
			}
		}
		if len(result) >= count {
			return result
		}
		if time.Now().After(deadline) {
			t.Fatal("Native heartbeat did not publish", len(result))
		}
		time.Sleep(time.Millisecond)
	}
}

func TestHeartbeatOwnsStartupLiveSettingsAndRestartWithoutNodeTimers(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	if reply := h.setting("user-1", "save-device", j.New("activityHeartbeatMs", 1750)); reply.Has("error") {
		t.Fatal(reply)
	}
	h.StartHeartbeat()
	h.StartHeartbeat()
	first := heartbeatEvents(t, h, 1)
	if len(first) != 1 || first[0].Get("runtime") != "go" || contextNumber(first[0].Get("pid")) != float64(os.Getpid()) || first[0].Get("heartbeatMs") != float64(1750) {
		t.Fatal(first)
	}
	memory := objectValue(first[0].Get("memory"))
	if contextNumber(memory.Get("heapUsed")) <= 0 || memory.Has("external") {
		t.Fatal("Heartbeat fabricated V8 measurements", memory)
	}
	startups := 0
	for _, event := range h.activity.recent("user-1", 0) {
		if objectValue(event).Get("type") == "system.started" {
			startups++
		}
	}
	if startups != 1 {
		t.Fatal("Duplicate heartbeat owner", startups)
	}
	h.configureHeartbeat("100")
	if changed := heartbeatEvents(t, h, 2); changed[1].Get("heartbeatMs") != float64(100) {
		t.Fatal(changed)
	}
	h.StopHeartbeat()
	before := len(heartbeatEvents(t, h, 2))
	time.Sleep(150 * time.Millisecond)
	if after := len(heartbeatEvents(t, h, 2)); after != before {
		t.Fatal("Stopped heartbeat kept publishing", before, after)
	}
	if reply := h.setting("user-1", "save-device", j.New("activityHeartbeatMs", 2200)); reply.Has("error") {
		t.Fatal(reply)
	}
	h.StartHeartbeat()
	if resumed := heartbeatEvents(t, h, before+1); resumed[before].Get("heartbeatMs") != float64(2200) {
		t.Fatal("Restart ignored current settings", resumed)
	}
}

func TestHeartbeatKeepsConcurrentPublishedSettingsAndCanStopDuringSourceRecovery(t *testing.T) {
	var unavailable atomic.Bool
	unavailable.Store(true)
	h := New(t.TempDir(), t.TempDir(), "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			if unavailable.Load() {
				return nil, errors.New("Original source temporarily unavailable")
			}
			return nil, nil
		}
		return nil, nil
	})
	defer h.Close()
	h.StartHeartbeat()
	h.configureHeartbeat(float64(2200))
	stopped := make(chan struct{})
	go func() { h.StopHeartbeat(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("Source outage trapped heartbeat shutdown")
	}
	if len(h.activity.recent("user-1", 0)) != 0 {
		t.Fatal("Unavailable source became fresh activity state")
	}
	h.StartHeartbeat()
	h.configureHeartbeat(float64(3300))
	unavailable.Store(false)
	if events := heartbeatEvents(t, h, 1); events[0].Get("heartbeatMs") != float64(3300) {
		t.Fatal("Startup overwrote newer published settings", events)
	}
}
