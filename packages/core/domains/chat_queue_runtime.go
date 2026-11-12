package domains

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) recoverChatQueueSession(user string, fields *j.Object) error {
	recovered, err := h.liveRuns.RecoverSession(user, stringValue(fields.Get("directory")), stringValue(fields.Get("sessionId")))
	if err != nil {
		return err
	}
	return h.publishChatRecovery(user, fields, recovered)
}

func (h *Handler) publishChatRecovery(user string, fields, recovered *j.Object) error {
	if len(values(recovered.Get("changed"))) == 0 {
		return nil
	}
	result := chatRecoveryChanges(recovered)
	// Canonical recovery is already accepted. Retain its publication under the
	// application lifetime while an independent listener recovers.
	for {
		if _, err := h.callback(h.done, "conversationChanges", user, j.New("fields", fields, "result", result)); err == nil {
			return nil
		}
		if err := executionPause(h.done, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

func chatRecoveryChanges(recovered *j.Object) *j.Object {
	result := j.New("changed", []any{}, "finalized", []any{}, "readUpdated", []any{})
	for _, value := range values(recovered.Get("changed")) {
		row := objectValue(value)
		result.Set("changed", append(values(result.Get("changed")), row.Get("id")))
		for _, key := range []string{"finalized", "readUpdated"} {
			if row.Get(key) == true {
				result.Set(key, append(values(result.Get(key)), row.Get("id")))
			}
		}
	}
	return result
}

// Accepted input wakes the existing dispatcher, including profiles introduced
// after startup discovery. Custom operator stores are not application queues.
func (h *Handler) wakeChatQueue(directory string) {
	user := filepath.Base(filepath.Dir(directory))
	if directory != filepath.Join(h.root, "users", user, "chats") {
		return
	}
	h.chatQueueMu.Lock()
	queue := h.chatQueue
	h.chatQueueMu.Unlock()
	if queue != nil {
		queue.addUser(user)
	}
}

func (h *Handler) chatQueueCheckpoint() *j.Object {
	h.chatQueueMu.Lock()
	defer h.chatQueueMu.Unlock()
	users := []any{}
	if q := h.chatQueue; q != nil {
		q.mu.Lock()
		for _, user := range q.users {
			users = append(users, user)
		}
		q.mu.Unlock()
	}
	return j.New("owner", fmt.Sprintf("chat-queue:%d", h.started.UnixNano()), "version", h.chatQueueVersion.Load(), "enabled", h.chatQueue != nil, "users", users)
}

func (h *Handler) startChatQueue(observation *j.Object) *chatQueue {
	h.chatQueueMu.Lock()
	defer h.chatQueueMu.Unlock()
	if h.chatQueue != nil || h.done.Err() != nil || h.executionClosing.Load() {
		return h.chatQueue
	}
	ctx, cancel := context.WithCancel(h.done)
	q := &chatQueue{h: h, ctx: ctx, cancel: cancel, users: []string{h.defaultUser}, dispatching: map[string]chan struct{}{}, workers: map[string]bool{}, wake: make(chan struct{}, 1), done: make(chan struct{})}
	for _, value := range values(observation.Get("users")) {
		if user := stringValue(value); user != "" && !slices.Contains(q.users, user) {
			q.users = append(q.users, user)
		}
	}
	h.chatQueue = q
	h.chatQueueVersion.Add(1)
	go q.run()
	return q
}

func (h *Handler) stopChatQueue() {
	h.chatQueueMu.Lock()
	q := h.chatQueue
	h.chatQueue = nil
	if q != nil {
		h.chatQueueVersion.Add(1)
		q.cancel()
	}
	h.chatQueueMu.Unlock()
	if q != nil {
		<-q.done
	}
}

func (h *Handler) detachChatQueue() {
	h.chatQueueMu.Lock()
	q := h.chatQueue
	if q != nil {
		q.cancel()
	}
	h.chatQueueMu.Unlock()
	if q != nil {
		<-q.done
	}
}

func (h *Handler) chatQueueLifecycle(ctx context.Context, input *j.Object) *j.Object {
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if err := h.restoreObservations(ctx); err != nil {
		return fileReply(nil, err).Merge(j.New("next", input, "delay", 250))
	}
	switch input.Get("command") {
	case "start", "tick":
		h.executionAdmission.RLock()
		defer h.executionAdmission.RUnlock()
		if h.executionDraining.Load() {
			return j.New("error", "Chat admission is paused while accepted work drains", "status", 503)
		}
		q := h.startChatQueue(nil)
		if q == nil {
			return fileReply(nil, errors.New("Chat queue is shutting down"))
		}
		q.addUser(user)
		if input.Get("command") == "tick" {
			select {
			case <-q.dispatchProfile(user):
			case <-ctx.Done():
				return fileReply(nil, context.Cause(ctx))
			}
		}
	case "stop":
		h.stopChatQueue()
	default:
		return fileReply(nil, errors.New("Unknown chat queue lifecycle operation"))
	}
	if err := h.rememberObservations(ctx); err != nil {
		return fileReply(nil, err).Merge(j.New("next", input, "delay", 250))
	}
	return j.New("result", nil, "chatQueue", h.chatQueueCheckpoint())
}
