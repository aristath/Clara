package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

type chatInvocation struct {
	user, session string
	cancel        context.CancelCauseFunc
	done          chan struct{}
	retired       bool
	retained      bool
}

func (h *Handler) chatExecutionCall(ctx context.Context, input *j.Object) *j.Object {
	if input.Get("command") == "work" {
		return j.New("result", h.nativeAgentWork())
	}
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if err := h.restoreObservations(ctx); err != nil {
		return fileReply(nil, err).Merge(j.New("next", input, "delay", 250))
	}
	if input.Get("command") == "shutdown" {
		if _, err := h.chatExecutionOwner(ctx, user, input); err != nil {
			return executionFailure(input, err)
		}
		reply := h.liveRunCall(ctx, j.New("user", user, "request", j.New("command", "shutdown")))
		if reply.Has("error") {
			return reply.Copy().Merge(j.New("next", input, "delay", 250))
		}
		return fileReply(nil, h.waitChatSession(ctx, "", ""))
	}
	if input.Get("command") == "wait" {
		return fileReply(nil, h.waitChatRun(ctx, user, stringValue(input.Get("id"))))
	}
	if input.Get("command") == "start" {
		state, err := h.startPersistentChat(ctx, user, stringValue(input.Get("id")), objectValue(input.Get("body")))
		if err != nil {
			return chatExecutionFailure(input, err)
		}
		return j.New("result", state)
	}
	return fileReply(nil, errors.New("Unknown chat execution operation"))
}

func chatExecutionFailure(input *j.Object, err error) *j.Object {
	reply := executionFailure(input, err)
	var admission *conversations.RunAdmissionError
	var failed failure
	if errors.As(err, &admission) {
		reply.Merge(j.New("code", "chat_run_busy", "status", 409))
	} else if errors.As(err, &failed) {
		reply.Set("status", failed.status)
	}
	return reply
}

func (h *Handler) waitChatRun(ctx context.Context, user, id string) error {
	h.chatMu.Lock()
	call := h.chatRuns[user+":"+id]
	h.chatMu.Unlock()
	if call != nil {
		select {
		case <-call.done:
			return nil
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	state, wake, unwatch, err := h.watchChatRun(ctx, user, id)
	if err != nil {
		return err
	}
	defer unwatch()
	for state.Get("status") == "running" {
		select {
		case <-wake:
			for {
				state, err = h.liveRuns.Snapshot(user, id)
				if err == nil {
					break
				}
				if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
					return err
				}
			}
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	return nil
}

// Shutdown waits all invocations; deletion waits one reserved session. Terminal
// runs can still own cleanup after their live replay has expired.
func (h *Handler) waitChatSession(ctx context.Context, user, session string) error {
	h.chatMu.Lock()
	pending := []*chatInvocation{}
	for _, call := range h.chatRuns {
		if (user == "" || call.user == user) && (session == "" || call.session == session) {
			pending = append(pending, call)
		}
	}
	h.chatMu.Unlock()
	for _, call := range pending {
		select {
		case <-call.done:
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	return nil
}

func (h *Handler) watchChatRun(ctx context.Context, user, id string) (*j.Object, <-chan struct{}, func(), error) {
	for {
		state, wake, unwatch, err := h.liveRuns.Watch(user, id)
		if err == nil {
			return state, wake, unwatch, nil
		}
		unwatch()
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return nil, nil, func() {}, err
		}
	}
}

func (h *Handler) executeNativeChat(ctx context.Context, user, id string, body *j.Object, call *chatInvocation) {
	defer func() {
		h.chatMu.Lock()
		defer h.chatMu.Unlock()
		close(call.done)
		if call.retired && h.chatRuns[user+":"+id] == call {
			delete(h.chatRuns, user+":"+id)
		}
	}()
	defer call.cancel(nil)
	state, wake, unwatch, err := h.watchChatRun(ctx, user, id)
	if err != nil || state == nil {
		unwatch()
		return
	}
	defer unwatch()
	var retained *j.Object
	for {
		retained, err = h.retainedChat(ctx, user, id)
		if err == nil {
			break
		}
		if executionPause(ctx, 250*time.Millisecond, nil) != nil {
			return
		}
	}
	h.chatMu.Lock()
	call.retained = retained != nil
	h.chatMu.Unlock()
	session := stringValue(body.Get("sessionId"))
	c := &chatExecutionContext{h: h, ctx: ctx, user: user, session: session, directory: filepath.Join(h.root, "users", user, "chats"), body: body}
	f := &chatForeground{c: c, id: id, host: stringValue(state.Get("executionHost")), run: state, retained: retained, stage: "initial"}
	if state.Get("status") != "running" {
		if retained != nil {
			if retained.Get("context") != nil {
				f.restoreChat()
			}
			for f.finishRetainedChat() != nil {
				if executionPause(h.done, 250*time.Millisecond, nil) != nil {
					return
				}
			}
		}
		return
	}
	observing, stop := context.WithCancel(ctx)
	defer stop()
	go func(state *j.Object) {
		for {
			if state.Get("aborted") == true || state.Get("status") != "running" {
				call.cancel(context.Canceled)
				return
			}
			select {
			case <-observing.Done():
				return
			case <-wake:
				updated, err := h.liveRuns.Snapshot(user, id)
				if err == nil {
					state = updated
				}
			}
		}
	}(state)
	kind := "chat"
	if session != "" {
		if document, err := h.contextDocument(j.New("directory", c.directory, "sessionId", session)); err == nil {
			classification := conversations.ContextMetadata(objectValue(objectValue(document.Get("metadata")).Get("meta")))
			if classification.Get("innerThought") == true || classification.Get("profile") == "inner_autonomy" || classification.Get("privateWorker") == true {
				kind = "inner"
			}
		}
	}
	finishWork := h.beginAgentWork(kind, id)
	defer finishWork()
	var prepared *chatExecutionContext
	if retained != nil && retained.Get("context") != nil {
		f.restoreChat()
		prepared = c
	} else if retained.Get("outcome") == nil {
		lease := chatLeaseID(f.host, id)
		if retained != nil {
			lease = stringValue(retained.Get("lease"))
		}
		prepared, err = h.prepareChatContext(ctx, user, body.Copy().Merge(j.New("retrieveMemories", true)), lease)
	}
	if err == nil && retained.Get("outcome") == nil {
		f.c = prepared
		err = f.execute()
	}
	if !errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
		status, message := "done", ""
		if outcome := objectValue(retained.Get("outcome")); outcome != nil {
			status, message = stringValue(outcome.Get("status")), stringValue(outcome.Get("error"))
		} else if ctx.Err() != nil {
			status = "cancelled"
		} else if err != nil {
			status, message = "error", err.Error()
		}
		if retained != nil {
			for f.retainChatOutcome(status, message) != nil {
				if executionPause(h.done, 250*time.Millisecond, nil) != nil {
					return
				}
			}
		}
		f.stage, f.operation = "finish", 0
		if status == "cancelled" {
			_ = f.activity("chat.cancelled", nil)
		} else if status == "error" {
			_, _ = f.live("event", j.New("event", j.New("type", "error", "error", message)))
			_ = f.activity("chat.failed", j.New("error", message))
		} else {
			_ = f.activity("chat.finished", j.New("status", status))
		}
		finish := j.New("status", status)
		if message != "" {
			finish.Set("error", message)
		}
		if _, err := f.live("finish", finish); err != nil {
			log.Printf("Chat completion remains with the live run owner: %v", err)
			if retained != nil {
				return // Keep physical receipts until canonical completion is proven.
			}
		} else if status == "done" && prepared != nil && session != "" {
			h.queueChatTitle(id, prepared)
		}
	}
	if retained != nil {
		if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
			return // The accepted physical request and MCP lease still belong to this run.
		}
		for f.finishRetainedChat() != nil {
			if executionPause(h.done, 250*time.Millisecond, nil) != nil {
				return
			}
		}
		return
	}
	for {
		if _, err := h.chatMCP(h.done, user, "release", j.New("id", chatLeaseID(f.host, id))); err == nil {
			break
		}
		if executionPause(h.done, 250*time.Millisecond, nil) != nil {
			break
		}
	}
}

func chatLeaseID(host, id string) string { return "chat:" + host + ":" + id }

func (h *Handler) forgetChatRuns(retired []any) {
	h.chatMu.Lock()
	defer h.chatMu.Unlock()
	for _, value := range retired {
		state := objectValue(value)
		key := stringValue(state.Get("userId")) + ":" + stringValue(state.Get("id"))
		if call := h.chatRuns[key]; call != nil {
			select {
			case <-call.done:
				delete(h.chatRuns, key)
			default:
				call.retired = true
			}
		}
	}
}

func (h *Handler) detachChats() {
	h.chatMu.Lock()
	defer h.chatMu.Unlock()
	for _, call := range h.chatRuns {
		call.cancel(conversations.ErrJobDetached)
	}
}
