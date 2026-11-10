package domains

import (
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) verifyLegacyHelper(ctx context.Context, host string, ready bool) error {
	value, err := h.contextProvider(ctx, h.defaultUser, "legacy-lifecycle", j.New())
	if err != nil {
		return err
	}
	state := objectValue(value)
	if host == "" || state.Get("host") != host || ready && state.Get("ready") != true {
		return errors.New("Legacy helper is unavailable, replaced or not ready")
	}
	return nil
}

// Readiness comes from the current private helper callback, not a replayed
// startup request. A helper replacement never reopens an actual Core shutdown.
func (h *Handler) resumeLegacyHelper(ctx context.Context, input *j.Object) *j.Object {
	host := stringValue(input.Get("helperHost"))
	if err := h.verifyLegacyHelper(ctx, host, true); err != nil {
		return fileReply(nil, err)
	}
	h.executionAdmission.RLock()
	closing, draining := h.executionClosing.Load() || h.done.Err() != nil, h.executionDraining.Load()
	h.executionAdmission.RUnlock()
	if closing {
		return fileReply(nil, errors.New("Core is shutting down"))
	}
	if !draining {
		return j.New("result", true)
	}
	h.playbookQueueMu.Lock()
	q := h.playbookQueue
	h.playbookQueueMu.Unlock()
	if q != nil && q.work.Err() != nil {
		select {
		case <-q.done:
		case <-ctx.Done():
			return fileReply(nil, context.Cause(ctx))
		}
	}
	h.executionAdmission.Lock()
	defer h.executionAdmission.Unlock()
	if h.executionClosing.Load() || h.done.Err() != nil {
		return fileReply(nil, errors.New("Core is shutting down"))
	}
	if !h.executionDraining.Load() {
		return j.New("result", true)
	}
	if h.executionDrainHost == "" || h.executionDrainHost == host {
		return fileReply(nil, errors.New("The current shutdown has not been replaced by a ready helper"))
	}
	// Verify again after waiting for a stopped supervisor; the helper may have
	// been replaced or begun shutting down while the callback was in flight.
	if err := h.verifyLegacyHelper(ctx, host, true); err != nil {
		return fileReply(nil, err)
	}
	h.playbookQueueMu.Lock()
	if old := h.playbookQueue; old != nil {
		select {
		case <-old.done:
			h.playbookQueue = nil
		default:
		}
	}
	h.playbookQueueMu.Unlock()
	if reply := h.playbookQueueCall(ctx, j.New("command", "start")); reply.Has("error") {
		return reply
	}
	if h.startChatQueue(nil) == nil {
		return fileReply(nil, errors.New("Chat queue is shutting down"))
	}
	if reply := h.liveRuns.Call(ctx, j.New("command", "start-admission")); reply.Has("error") {
		return reply
	}
	h.executionDrainHost = ""
	h.executionDraining.Store(false)
	return j.New("result", true)
}
