package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) acceptVoiceCommand(ctx context.Context, user string, delivery *j.Object) error {
	h.voiceCommandMu.Lock()
	defer h.voiceCommandMu.Unlock()
	if strings.TrimSpace(stringValue(delivery.Get("text"))) == "" {
		return nil
	}
	id := "voice:" + h.root + ":" + user + ":" + stringValue(delivery.Get("utteranceId"))
	h.pendingMu.Lock()
	existing := h.pending[id]
	h.pendingMu.Unlock()
	if existing != nil {
		return nil
	}
	frame := j.New("domain", "voice-command", "user", user, "callId", id, "delivery", delivery, "now", float64(time.Now().UnixMilli()))
	if err := h.rememberPublicWrite(ctx, user, frame); err != nil {
		return err
	}
	h.pendingMu.Lock()
	call := h.retainWriteLocked(id, stringValue(frame.Get("consumer")), frame)
	call.orphan = true
	h.pendingMu.Unlock()
	go h.finishOrphan(id, call)
	return nil
}

// The utterance is the existing canonical append receipt. The pending frame
// carries cancellation and reply admission until they settle after Core loss.
func (h *Handler) voiceCommand(ctx context.Context, input *j.Object) *j.Object {
	user := stringValue(input.Get("user"))
	delivery := objectValue(input.Get("delivery"))
	target := objectValue(delivery.Get("target"))
	session := stringValue(target.Get("sessionId"))
	next := input.Copy()
	wait := func(err error) *j.Object {
		reply := j.New("next", next, "delay", 100)
		if err != nil {
			reply.Set("error", err.Error())
		}
		return reply
	}
	fail := func(err error) *j.Object {
		_, _ = h.audioCall(ctx, user, j.New("op", "voice-error", "utteranceId", delivery.Get("utteranceId"), "partial", delivery.Get("text"), "error", err.Error()))
		return fileReply(nil, err)
	}
	fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", session)
	switch input.Get("stage") {
	case nil:
		if _, err := h.voiceChat(user, session); err != nil {
			var problem failure
			if errors.As(err, &problem) && (problem.status == 404 || problem.status == 423) {
				return fail(err)
			}
			return wait(err)
		}
		messages, err := h.conversationRead(fields, "messages")
		if err != nil {
			return wait(err)
		}
		for _, value := range values(messages) {
			message := objectValue(value)
			if message.Get("request_id") == "voice:"+stringValue(delivery.Get("utteranceId")) {
				if contextText(message) != strings.TrimSpace(stringValue(delivery.Get("text"))) {
					return fail(errors.New("Voice utterance identity belongs to its original command"))
				}
				return j.New("result", true)
			}
		}
		run, err := h.conversationRun(ctx, user, session)
		if err != nil {
			return wait(err)
		}
		origin := stringValue(delivery.Get("utteranceId"))
		if run.Get("status") == "running" {
			next.Set("stopRun", run.Get("id"))
			origin = stringValue(run.Get("id"))
		}
		next.Merge(j.New("stage", "append", "replyId", fmt.Sprintf("voice-%x", sha256.Sum256([]byte(user+"\x00"+session+"\x00"+origin)))))
		for _, pending := range h.pendingVoiceCommands(input) {
			if pending.Get("replyId") != nil {
				next.Merge(j.New("replyId", pending.Get("replyId"), "stopRun", pending.Get("stopRun")))
				break
			}
		}
	case "append":
		part := j.New("type", "text", "text", strings.TrimSpace(stringValue(delivery.Get("text"))), "source", "speech")
		if delivery.Get("transcriptions") != nil {
			part.Set("transcriptions", delivery.Get("transcriptions"))
		}
		fields.Merge(j.New("role", "user", "requestId", "voice:"+stringValue(delivery.Get("utteranceId")), "fallbackTitle", true,
			"content", j.New("version", 2, "parts", []any{part})))
		message, err := h.conversationMutation(ctx, user, fields, "append")
		if err != nil {
			var problem failure
			if errors.As(err, &problem) && (problem.status == 404 || problem.status == 423) {
				return fail(err)
			}
			return wait(err)
		}
		if message == nil {
			return fail(errors.New("The selected voice chat was deleted"))
		}
		next.Merge(j.New("stage", "interrupt", "messageId", objectValue(message).Get("id")))
	case "interrupt":
		if id := stringValue(input.Get("stopRun")); id != "" {
			if err := h.abortConversationTarget(ctx, user, session, j.New("runId", id), false); err != nil {
				return wait(err)
			}
			// Release the command serializer while cancellation settles so later
			// utterances can append and join this same pending reply.
			settled, cancel := context.WithTimeout(ctx, time.Millisecond)
			err := h.waitChatRun(settled, user, id)
			cancel()
			if err != nil {
				if errors.Is(err, context.DeadlineExceeded) {
					return wait(nil)
				}
				return wait(err)
			}
		}
		next.Set("stage", "reply")
	case "reply":
		for _, pending := range h.pendingVoiceCommands(input) {
			if pending.Get("stage") == nil || pending.Get("stage") == "append" {
				return wait(nil)
			}
		}
		chat, err := h.voiceChat(user, session)
		if err != nil {
			var problem failure
			if errors.As(err, &problem) && (problem.status == 404 || problem.status == 423) {
				return j.New("result", true) // The accepted command remains canonical.
			}
			return wait(err)
		}
		messages, err := h.conversationRead(fields, "messages")
		if err != nil {
			return wait(err)
		}
		_, err = h.startPersistentChat(ctx, user, stringValue(input.Get("replyId")), j.New("sessionId", session, "agentId", chat.Get("agent_id"), "messages", messages))
		if err != nil {
			var busy *conversations.RunAdmissionError
			if errors.As(err, &busy) {
				return j.New("result", true)
			}
			return wait(err)
		}
		return j.New("result", true)
	default:
		return fail(errors.New("Unknown voice command continuation"))
	}
	if err := h.rememberPublicWrite(ctx, user, next); err != nil {
		return wait(err)
	}
	return wait(nil)
}

// All voice advancements acquire voiceCommandMu before their own receipt lock.
// Inspect those existing frames to coalesce replies without another pending map.
func (h *Handler) pendingVoiceCommands(input *j.Object) []*j.Object {
	h.pendingMu.Lock()
	calls := []*pendingWrite{}
	for id, call := range h.pending {
		if call.domain == "voice-command" && id != input.Get("callId") {
			calls = append(calls, call)
		}
	}
	h.pendingMu.Unlock()
	frames := []*j.Object{}
	for _, call := range calls {
		call.Lock()
		frame := call.input.Copy()
		call.Unlock()
		if frame.Get("user") == input.Get("user") && objectValue(objectValue(frame.Get("delivery")).Get("target")).Get("sessionId") == objectValue(objectValue(input.Get("delivery")).Get("target")).Get("sessionId") {
			frames = append(frames, frame)
		}
	}
	return frames
}
