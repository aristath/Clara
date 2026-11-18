package domains

import (
	"context"
	"log"
	"path/filepath"
	"time"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) cleanupPlaybookHistory(ctx context.Context, now float64) (any, error) {
	directory := filepath.Join(h.root, "users")
	if err := h.media.Prepare(media.Record{"usersDirectory": directory}); err != nil {
		return nil, err
	}
	users, err := storage.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	roots := []string{}
	for _, user := range users {
		if !user.IsDir() {
			continue
		}
		roots = append(roots, filepath.Join(directory, user.Name(), "actions"))
	}
	if err := h.media.Prepare(media.Record{"usersDirectory": directory}); err != nil {
		return nil, err
	}
	// Only the current writer prunes canonical records. Re-observing this local,
	// idempotent operation after a lost reply is safe; no provider effect runs.
	protected, err := h.conversations.PendingJobHistory(roots)
	if err != nil {
		return nil, err
	}
	return h.callback(ctx, "playbookPrune", h.defaultUser, j.New("protectedIds", protected, "now", now))
}

func (h *Handler) startPlaybookCleanup() {
	h.historyCleanupMu.Lock()
	defer h.historyCleanupMu.Unlock()
	if h.historyCleanupStopped || h.historyCleanupDone != nil || h.done.Err() != nil {
		return
	}
	ctx, cancel := context.WithCancel(h.done)
	done := make(chan struct{})
	h.historyCleanupCancel, h.historyCleanupDone = cancel, done
	go func() {
		defer close(done)
		timer := time.NewTicker(5 * time.Minute)
		defer timer.Stop()
		for {
			if ctx.Err() != nil {
				return
			}
			if _, err := h.cleanupPlaybookHistory(ctx, float64(time.Now().UnixMilli())); err != nil && ctx.Err() == nil {
				log.Printf("Playbook history cleanup deferred: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
		}
	}()
}

func (h *Handler) stopPlaybookCleanup() {
	h.historyCleanupMu.Lock()
	h.historyCleanupStopped = true
	cancel, done := h.historyCleanupCancel, h.historyCleanupDone
	if cancel != nil {
		cancel()
	}
	h.historyCleanupMu.Unlock()
	if done != nil {
		<-done
	}
}
