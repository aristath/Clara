package domains

import (
	"context"
	"fmt"
	"log"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The disposable queue rides the existing process-replacement observation.
// Summaries and all canonical state still live in the one conversation file.
func (h *Handler) compactionCheckpoint() *j.Object {
	h.compactionMu.Lock()
	defer h.compactionMu.Unlock()
	entries := []any{}
	version := h.compactionVersion.Load()
	if c := h.compactor; c != nil {
		c.mu.Lock()
		pending := append([]compactEntry{}, c.pending...)
		if c.active != nil {
			pending = append(pending, *c.active)
		}
		for _, entry := range pending {
			entries = append(entries, j.New("user", entry.user, "directory", entry.directory, "session", entry.session,
				"through", entry.through, "due", entry.due, "priority", entry.priority, "record", j.Clone(entry.record)))
		}
		version = h.compactionVersion.Load()
		c.mu.Unlock()
	}
	return j.New("owner", fmt.Sprintf("chat-compaction:%d", h.started.UnixNano()), "version", version, "enabled", h.compactor != nil, "entries", entries)
}

func (h *Handler) startCompactor(observation *j.Object) {
	h.compactionMu.Lock()
	defer h.compactionMu.Unlock()
	if h.compactor != nil || h.done.Err() != nil {
		return
	}
	c := newChatCompactor(h)
	for _, value := range values(observation.Get("entries")) {
		entry := objectValue(value)
		c.pending = append(c.pending, compactEntry{user: stringValue(entry.Get("user")), directory: stringValue(entry.Get("directory")), session: stringValue(entry.Get("session")), through: contextNumber(entry.Get("through")), due: int64(contextNumber(entry.Get("due"))), priority: entry.Get("priority") == true, record: objectValue(entry.Get("record"))})
	}
	h.compactor = c
	h.compactionVersion.Add(1)
	c.loopDone = make(chan struct{})
	go func() {
		defer close(c.loopDone)
		timer := time.NewTicker(time.Second)
		defer timer.Stop()
		warning := ""
		for {
			select {
			case <-c.ctx.Done():
				return
			case now := <-timer.C:
				err := h.rememberObservations(c.ctx)
				if err == nil {
					err = c.tick(now.UnixMilli())
				}
				message := ""
				if err != nil && c.ctx.Err() == nil {
					message = err.Error()
				}
				if warning != message {
					warning = message
					if message != "" {
						log.Printf("Chat compaction retained for recovery: %s", message)
					}
				}
			}
		}
	}()
}

func (h *Handler) stopCompactor() {
	h.compactionMu.Lock()
	c := h.compactor
	h.compactor = nil
	if c != nil {
		h.compactionVersion.Add(1)
	}
	h.compactionMu.Unlock()
	if c != nil {
		c.stop()
		if c.loopDone != nil {
			<-c.loopDone
		}
	}
}

func (h *Handler) detachCompactor() {
	h.compactionMu.Lock()
	c := h.compactor
	h.compactionMu.Unlock()
	if c != nil {
		c.stop()
		if c.loopDone != nil {
			<-c.loopDone
		}
	}
}

func (h *Handler) scheduleCompaction(entry compactEntry) (bool, error) {
	h.compactionMu.Lock()
	c := h.compactor
	h.compactionMu.Unlock()
	if c == nil {
		return false, nil
	}
	return true, c.schedule(entry)
}

func (h *Handler) compactionLifecycle(ctx context.Context, input *j.Object) *j.Object {
	if err := h.restoreObservations(ctx); err != nil {
		return j.New("error", err.Error(), "next", input.Copy(), "delay", 250)
	}
	switch input.Get("command") {
	case "start-compaction":
		h.startCompactor(nil)
	case "stop-compaction":
		h.stopCompactor()
	default:
		return j.New("error", "Unknown chat compaction lifecycle operation")
	}
	if err := h.rememberObservations(ctx); err != nil {
		return j.New("error", err.Error(), "next", input.Copy(), "delay", 250)
	}
	return j.New("result", true)
}
