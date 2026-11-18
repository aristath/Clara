package domains

import (
	"context"
	"errors"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) chatExecutionOwner(ctx context.Context, user string, input *j.Object) (*executionRuntime, error) {
	x, err := h.bindChatExecution(ctx, user, input)
	if err == nil && h.executionProfiles != nil && !x.stopped.Load() {
		x.startSupervisor()
	}
	return x, err
}

func (h *Handler) bindChatExecution(ctx context.Context, user string, input *j.Object) (*executionRuntime, error) {
	request := input.Copy()
	if !truthy(request.Get("executionHost")) {
		value, err := h.callback(ctx, "jobProvider", user, j.New("command", "list"))
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		request.Set("executionHost", objectValue(value).Get("host"))
	}
	x, err := h.executionOwner(ctx, request)
	if err == nil {
		err = h.bindLiveExecution(ctx, x)
	}
	return x, err
}

func (h *Handler) chatInvocation(user, id string, body *j.Object) *chatInvocation {
	key := user + ":" + id
	h.chatMu.Lock()
	defer h.chatMu.Unlock()
	call := h.chatRuns[key]
	if call != nil && call.retained {
		select {
		case <-call.done:
			call = nil // Resume only a retained outcome/cleanup, never a new model identity.
		default:
		}
	}
	if call == nil {
		native, cancel := context.WithCancelCause(h.done)
		call = &chatInvocation{user: user, session: stringValue(body.Get("sessionId")), cancel: cancel, done: make(chan struct{})}
		h.chatRuns[key] = call
		go h.executeNativeChat(native, user, id, objectValue(j.Clone(body)), call)
	}
	return call
}

func (h *Handler) cleanupChatRuns(ctx context.Context) error {
	retired, err := h.liveRuns.Cleanup(ctx, float64(time.Now().UnixMilli()))
	// Earlier retirements remain final if a later observation is unavailable.
	h.forgetChatRuns(retired)
	return err
}

// Used by every native queued/continuation producer. The same run ID owns
// creation, observation and model execution, including after a lost reply.
func (h *Handler) startPersistentChat(ctx context.Context, user, id string, body *j.Object) (*j.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, context.Cause(ctx)
	}
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	_, err := h.chatExecutionOwner(ctx, user, j.New())
	if err != nil {
		return nil, err
	}
	if id == "" {
		id = uuid()
	}
	if err := h.cleanupChatRuns(ctx); err != nil {
		return nil, err
	}
	request := j.New("command", "create", "userId", user, "id", id, "callId", id, "sessionId", body.Get("sessionId"), "directory", filepath.Join(h.root, "users", user, "chats"),
		"executionHost", h.chatOwner, "requireIdleQueue", len(values(body.Get("toolFailureIds"))) > 0, "toolFailureIds", body.Get("toolFailureIds"))
	if body.Has("newThoughtMessageId") {
		request.Set("newThoughtMessageId", body.Get("newThoughtMessageId"))
	}
	reply := h.liveRuns.Call(ctx, request)
	// Registration has already admitted this identity. Retain and finish it
	// under the native lifetime even if its queue or HTTP observer disconnects.
	for reply.Get("storage") == true {
		if err := executionPause(h.done, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
		reply = h.liveRuns.Call(h.done, request)
	}
	if reply.Has("error") {
		if reply.Get("code") == "chat_run_busy" {
			return nil, &conversations.RunAdmissionError{}
		}
		if status := contextNumber(reply.Get("status")); status > 0 {
			return nil, failure{int(status), stringValue(reply.Get("error"))}
		}
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	state := objectValue(reply.Get("run"))
	if state == nil {
		return nil, errors.New("Chat run is unavailable")
	}
	if state.Get("status") == "running" && state.Get("executionHost") == h.chatOwner {
		h.chatInvocation(user, id, body)
	}
	return state, nil
}
