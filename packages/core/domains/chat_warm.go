package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type chatWarm struct {
	done chan struct{}
	err  error
}

// Native finalization wakes the existing context owner directly. Remaining TS
// producers may still relay their own changes until their callers migrate.
func (h *Handler) StartChatRecall() {
	h.recallMu.Lock()
	h.recallStopped = false
	h.recallMu.Unlock()
}

func (h *Handler) queueChatRecall(user, directory, session string) {
	h.recallMu.Lock()
	stopped := h.recallStopped
	h.recallMu.Unlock()
	if stopped || session == "" || h.executionClosing.Load() {
		return
	}
	h.queueChatBackground(j.New("domain", "chat-background", "command", "recall", "callId", "chat-recall:"+uuid(),
		"user", user, "directory", directory, "sessionId", session, "automatic", true,
		"public", true, "consumer", storage.WriterIdentity(os.Getpid())))
}

func (h *Handler) chatRecallLifecycle(ctx context.Context, input *j.Object) *j.Object {
	command := stringValue(input.Get("command"))
	if command == "start-recall" || command == "stop-recall" {
		h.recallMu.Lock()
		h.recallStopped = command == "stop-recall"
		pending := []*chatWarm{}
		if h.recallStopped {
			for _, call := range h.recallWarming {
				pending = append(pending, call)
			}
		}
		h.recallMu.Unlock()
		for _, call := range pending {
			select {
			case <-call.done:
			case <-ctx.Done():
				return fileReply(nil, context.Cause(ctx))
			}
		}
		return j.New("result", nil)
	}
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return fileReply(nil, err)
	}
	if command == "preview-context" {
		return h.chatContextRead(ctx, user, input)
	}
	if command != "recall" {
		return fileReply(nil, errors.New("Unknown chat recall operation"))
	}
	if err := h.restoreObservations(ctx); err != nil {
		return j.New("error", err.Error(), "next", input, "delay", 250)
	}
	// Recover this invocation's own lease before joining another warm request.
	// A follower must never release the current leader's resource identity.
	if input.Get("contextLease") == true {
		if _, err := h.chatMCP(ctx, user, "release", j.New("id", chatContextLease(input))); err != nil {
			return j.New("error", err.Error(), "next", input, "delay", 250)
		}
		if input.Get("contextComplete") == true {
			return h.chatContextRead(ctx, user, input)
		}
		if err := h.forgetPublicWrite(ctx, user, stringValue(input.Get("callId"))); err != nil {
			return j.New("error", err.Error(), "next", input, "delay", 250)
		}
		input = input.Copy().Without("contextLease")
	}
	if !truthy(input.Get("directory")) {
		input = input.Copy().Merge(j.New("directory", filepath.Join(h.root, "users", user, "chats")))
	}
	key := stringValue(input.Get("directory")) + "/" + stringValue(input.Get("sessionId"))
	h.recallMu.Lock()
	if h.recallStopped && input.Get("automatic") == true && input.Get("contextLease") != true {
		h.recallMu.Unlock()
		return j.New("result", nil)
	}
	call := h.recallWarming[key]
	if call != nil {
		h.recallMu.Unlock()
		select {
		case <-call.done:
			return fileReply(nil, call.err)
		case <-ctx.Done():
			return fileReply(nil, context.Cause(ctx))
		}
	}
	call = &chatWarm{done: make(chan struct{})}
	if h.recallWarming == nil {
		h.recallWarming = map[string]*chatWarm{}
	}
	h.recallWarming[key] = call
	h.recallMu.Unlock()
	defer func() {
		h.recallMu.Lock()
		delete(h.recallWarming, key)
		close(call.done)
		h.recallMu.Unlock()
	}()
	reply := h.chatContextRead(ctx, user, input)
	for next := objectValue(reply.Get("next")); next != nil; next = objectValue(reply.Get("next")) {
		if executionPause(ctx, 250*time.Millisecond, nil) != nil {
			return reply
		}
		reply = h.chatContextRead(ctx, user, next)
	}
	if reply.Has("error") {
		call.err = errors.New(stringValue(reply.Get("error")))
	}
	return reply
}

func chatContextLease(input *j.Object) string {
	return "chat-context:" + stringValue(input.Get("callId"))
}

// Read-only context work can be repeated after process loss. The existing
// invocation receipt carries its lease and returned snapshot through cleanup.
func (h *Handler) chatContextRead(ctx context.Context, user string, input *j.Object) *j.Object {
	next := input.Copy()
	deferred := func(err error) *j.Object {
		return j.New("error", err.Error(), "next", next, "delay", 250)
	}
	if err := h.restoreObservations(ctx); err != nil {
		return deferred(err)
	}
	if _, err := h.sourceRoot(objectValue(input.Get("source"))); err != nil {
		return deferred(err)
	}
	lease := chatContextLease(input)
	if input.Get("contextLease") == true {
		if _, err := h.chatMCP(ctx, user, "release", j.New("id", lease)); err != nil {
			return deferred(err)
		}
	}
	if input.Get("contextComplete") != true {
		if input.Get("command") == "recall" {
			eligible, err := h.chatRecallEligible(user, input)
			if err != nil || !eligible {
				return fileReply(nil, err)
			}
		}
		next.Set("contextLease", true)
		if err := h.rememberPublicWrite(ctx, user, next); err != nil {
			return deferred(err)
		}
		var value any
		var err error
		if input.Get("command") == "preview-context" {
			value, err = h.previewChatContext(ctx, user, objectValue(input.Get("body")), lease)
		} else {
			_, err = h.prepareChatContext(ctx, user, j.New("sessionId", input.Get("sessionId"), "messages", []any{}, "retrieveMemories", true), lease)
		}
		next.Set("contextComplete", true)
		next.Set("contextResult", value)
		if err != nil {
			next.Set("contextError", err.Error())
		}
		if err := h.rememberPublicWrite(ctx, user, next); err != nil {
			return deferred(err)
		}
		if _, err := h.chatMCP(ctx, user, "release", j.New("id", lease)); err != nil {
			return deferred(err)
		}
	}
	if err := h.forgetPublicWrite(ctx, user, stringValue(input.Get("callId"))); err != nil {
		return deferred(err)
	}
	if next.Has("contextError") {
		return fileReply(nil, errors.New(stringValue(next.Get("contextError"))))
	}
	return j.New("result", next.Get("contextResult"))
}

func (h *Handler) chatRecallEligible(user string, input *j.Object) (bool, error) {
	directory := stringValue(input.Get("directory"))
	if directory == "" {
		directory = filepath.Join(h.root, "users", user, "chats")
	}
	chat, err := h.contextDocument(j.New("directory", directory, "sessionId", input.Get("sessionId")))
	if err != nil {
		return false, err
	}
	classification := conversations.ContextMetadata(objectValue(objectValue(chat.Get("metadata")).Get("meta")))
	if chat == nil || classification.Get("internal") == true && classification.Get("innerThought") != true {
		return false, nil
	}
	loaded := h.setting(user, "load", nil)
	if loaded.Has("error") {
		return false, errors.New(stringValue(loaded.Get("error")))
	}
	return objectValue(objectValue(loaded.Get("result")).Get("memoryContext")).Get("enabled") != false, nil
}
