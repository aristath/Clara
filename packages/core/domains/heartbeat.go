package domains

import (
	"context"
	"log"
	"math"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	settings "github.com/aristath/go-settings"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type activityHeartbeat struct {
	sync.Mutex
	interval float64
	version  uint64
	changed  chan struct{}
	cancel   context.CancelFunc
	stopped  chan struct{}
}

// Core owns one lifecycle producer; settings updates only wake that producer.
func (h *Handler) StartHeartbeat() {
	b := &h.heartbeat
	b.Lock()
	defer b.Unlock()
	if b.cancel != nil || h.done.Err() != nil || h.servicesStopped.Load() {
		return
	}
	ctx, cancel := context.WithCancel(h.done)
	b.cancel, b.stopped, b.changed = cancel, make(chan struct{}), make(chan struct{}, 1)
	version := b.version
	go func() {
		defer close(b.stopped)
		for {
			if err := h.restoreObservations(ctx); err == nil {
				break
			}
			if executionPause(ctx, 250*time.Millisecond, nil) != nil {
				return
			}
		}
		loaded := h.setting(h.defaultUser, "load-device", nil)
		interval := float64(settings.DefaultActivityHeartbeatMS)
		if loaded.Has("error") {
			log.Printf("Activity heartbeat settings unavailable: %s", stringValue(loaded.Get("error")))
		} else if saved := objectValue(loaded.Get("result")); saved.Has("activityHeartbeatMs") {
			interval = settings.ActivityHeartbeatMS(saved.Get("activityHeartbeatMs"))
		}
		b.Lock()
		// A settings publication may have arrived while startup restored its sources.
		if b.version == version {
			b.interval = interval
		}
		select {
		case <-b.changed:
		default:
		}
		b.Unlock()
		h.emitLifecycle(ctx, j.New("type", "system.started", "scope", "system", "status", "ok", "pid", os.Getpid(), "startedAt", float64(h.started.UnixMilli()), "heartbeatMs", h.heartbeatInterval()))
		for ctx.Err() == nil {
			h.emitLifecycle(ctx, h.heartbeatEvent(time.Now()))
			delay := time.Duration(math.Min(h.heartbeatInterval(), float64((time.Duration(1<<63-1))/time.Millisecond))) * time.Millisecond
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-b.changed:
				timer.Stop()
			case <-timer.C:
			}
		}
	}()
}

func (h *Handler) heartbeatInterval() float64 {
	h.heartbeat.Lock()
	defer h.heartbeat.Unlock()
	return h.heartbeat.interval
}
func (h *Handler) configureHeartbeat(value any) {
	b := &h.heartbeat
	b.Lock()
	defer b.Unlock()
	b.version++
	interval := settings.ActivityHeartbeatMS(value)
	if interval == b.interval {
		return
	}
	b.interval = interval
	if b.cancel != nil {
		select {
		case b.changed <- struct{}{}:
		default:
		}
	}
}
func (h *Handler) StopHeartbeat() {
	b := &h.heartbeat
	b.Lock()
	cancel, stopped := b.cancel, b.stopped
	b.Unlock()
	if cancel == nil {
		return
	}
	cancel()
	<-stopped
	b.Lock()
	if b.stopped == stopped {
		b.cancel = nil
	}
	b.Unlock()
}
func (h *Handler) heartbeatEvent(now time.Time) *j.Object {
	var memory runtime.MemStats
	runtime.ReadMemStats(&memory)
	stats := j.New("heapUsed", float64(memory.HeapAlloc), "heapTotal", float64(memory.HeapSys), "runtimeBytes", float64(memory.Sys))
	if data, err := storage.ReadFile("/proc/self/statm"); err == nil {
		fields := strings.Fields(string(data))
		if len(fields) > 1 {
			if pages, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
				stats.Set("rss", float64(pages)*float64(os.Getpagesize()))
			}
		}
	}
	return j.New("type", "system.heartbeat", "scope", "system", "status", "ok", "runtime", "go", "pid", os.Getpid(), "uptimeSeconds", math.Round(now.Sub(h.started).Seconds()), "startedAt", float64(h.started.UnixMilli()), "now", float64(now.UnixMilli()), "heartbeatMs", h.heartbeatInterval(), "memory", stats)
}
