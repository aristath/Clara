package domains

import (
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) verifyExecutionHost(ctx context.Context, host string) error {
	value, err := h.callback(ctx, "jobProvider", h.defaultUser, j.New("command", "list"))
	if err != nil {
		return err
	}
	state := objectValue(value)
	if host == "" || state.Get("host") != host || state.Get("stopping") == true {
		return errors.New("Execution owner is unavailable, replaced or stopping")
	}
	return nil
}

// Only an explicit reversible pause by the current retained owner can resume.
// An application shutdown and independent admission controls remain closed.
func (h *Handler) resumeExecution(ctx context.Context, input *j.Object) *j.Object {
	host := stringValue(input.Get("executionHost"))
	if err := h.verifyExecutionHost(ctx, host); err != nil {
		return fileReply(nil, err)
	}
	h.executionAdmission.Lock()
	defer h.executionAdmission.Unlock()
	if h.executionClosing.Load() || h.done.Err() != nil {
		return fileReply(nil, errors.New("Core is shutting down"))
	}
	if !h.executionDraining.Load() {
		return j.New("result", true)
	}
	if h.executionDrainHost == "" || h.executionDrainHost != host {
		return fileReply(nil, errors.New("The application shutdown cannot be resumed by this execution owner"))
	}
	h.playbookQueueMu.Lock()
	if old := h.playbookQueue; old != nil {
		select {
		case <-old.done:
			h.playbookQueue = nil
		default:
			h.playbookQueueMu.Unlock()
			return fileReply(nil, errors.New("Accepted work is still draining"))
		}
	}
	h.playbookQueueMu.Unlock()
	if reply := h.playbookQueueCall(ctx, j.New("command", "start")); reply.Has("error") {
		return reply
	}
	if h.startChatQueue(nil) == nil {
		return fileReply(nil, errors.New("Chat queue is shutting down"))
	}
	h.executionDrainHost = ""
	h.executionDraining.Store(false)
	return j.New("result", true)
}
