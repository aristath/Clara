package domains

import (
	"context"
	"crypto/rand"
	"fmt"

	chatcontext "github.com/aristath/go-chat-context"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

func conversationFailure(transition *j.Object) error {
	if transition.Get("error") == nil {
		return nil
	}
	message := stringValue(transition.Get("error"))
	status := 500
	if transition.Get("storage") == true {
		status = 503
	}
	if transition.Get("conflict") == true {
		status = 409
	}
	if id := stringValue(transition.Get("historyError")); id != "" {
		status = 422
		message = fmt.Sprintf("Conversation %s.md needs repair: %s", id, message)
	}
	if message == "Session not found" {
		status = 404
	}
	if message == "Conversation is being deleted" {
		status = 409
	}
	if message == "Session is locked" {
		status = 423
	}
	return failure{status, message}
}

func (h *Handler) publishConversationMutation(ctx context.Context, user string, q *j.Object) (any, error) {
	if err := h.rememberObservations(ctx); err != nil {
		return nil, err
	}
	id := rand.Text()
	if q.Get("command") == "recover" && stringValue(q.Get("recoveryId")) != "" {
		id = stringValue(q.Get("recoveryId"))
	}
	pending := j.New("domain", "conversation-write", "op", "publish", "user", user, "callId", id, "request", q)
	if err := h.rememberPublicWrite(ctx, user, pending); err != nil {
		return nil, err
	}
	current := pending.Copy()
	current.Set("recovering", false)
	consumer := stringValue(pending.Get("consumer"))
	h.pendingMu.Lock()
	call := h.retainWriteLocked(id, consumer, current)
	h.pendingMu.Unlock()
	reply := h.advanceWrite(id, call, current)
	if reply.Get("next") != nil {
		h.pendingMu.Lock()
		call.orphan = true
		h.pendingMu.Unlock()
		go h.finishOrphan(id, call)
		return nil, failure{503, "Conversation update retained; waiting for recovery"}
	}
	if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
		return nil, err
	}
	if err := h.forgetPublicWrite(ctx, user, id); err != nil {
		return nil, err
	}
	if err := conversationFailure(reply); err != nil {
		return nil, err
	}
	return reply.Get("result"), nil
}

// The retained continuation contains only the existing native mutation intent
// and its saved result. Replaying notification/invalidation cannot republish an
// old transcript over newer edits or rerun a model/tool/provider action.
func (h *Handler) conversationWrite(input *j.Object) *j.Object {
	user := stringValue(input.Get("user"))
	q, _ := input.Get("request").(*j.Object)
	q = q.Copy()
	q.Set("op", "autonomy")
	q.Set("action", "mutation")
	if input.Get("recovering") == true {
		q.Set("recovering", true)
	}
	saved, _ := input.Get("saved").(*j.Object)
	next := input.Copy()
	next.Set("recovering", true)
	if saved == nil && q.Get("command") == "delete" && input.Get("stopped") != true {
		begin, err := h.conversationState("mutation", q.Copy().Merge(j.New("command", "delete-begin", "reservation", input.Get("callId"))))
		if err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
		reservation := begin.(*j.Object).Get("value")
		if reservation == nil {
			return j.New("result", false)
		}
		q.Set("reservation", reservation)
		next.Set("request", q)
		if err := h.rememberObservations(h.done); err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
		if err := h.rememberPublicWrite(h.done, user, next); err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
		if err := h.stopConversationExecution(h.done, user, stringValue(q.Get("sessionId"))); err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
		target, err := h.conversationState("mutation", q.Copy().Merge(j.New("command", "history-target", "deleting", true)))
		if err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
		if observed, _ := target.(*j.Object).Get("value").(*j.Object); observed != nil {
			q.Merge(observed)
		}
		next.Set("request", q)
		next.Set("stopped", true)
		if err := h.rememberPublicWrite(h.done, user, next); err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
	}
	if saved == nil {
		if q.Get("command") == "recover" {
			recovered, err := h.liveRuns.RecoverOrphans(user, q)
			if err != nil {
				return j.New("error", err.Error(), "next", next, "delay", 250)
			}
			saved = chatRecoveryChanges(recovered)
			saved.Set("value", recovered)
		}
	}
	if saved == nil {
		request := q
		if q.Get("command") == "compact-record" {
			loaded := h.setting(user, "load", nil)
			if loaded.Has("error") {
				return j.New("error", loaded.Get("error"), "next", next, "delay", 250)
			}
			if chatcontext.Fingerprint(settings.ResolveChatCompaction(objectValue(loaded.Get("result")).Get("chatCompaction"))) != objectValue(q.Get("record")).Get("recipe") {
				return j.New("result", false)
			}
			request = j.New("op", "compact-record", "directory", q.Get("directory"), "id", q.Get("sessionId"), "record", q.Get("record"))
		}
		raw := h.conversations.Call(request, nil)
		if q.Get("command") == "compact-record" {
			if raw.Has("error") {
				raw.Set("storage", true)
			} else {
				raw.Set("value", j.New("value", j.New("value", raw.Get("value"), "changed", []any{})))
			}
		}
		transition, _ := raw.Get("value").(*j.Object)
		if raw.Get("error") != nil {
			transition = raw
		}
		if transition.Get("error") != nil {
			reply := transition.Copy()
			if transition.Get("storage") == true || transition.Get("retry") == true {
				reply.Set("next", next)
				reply.Set("delay", 250)
			}
			return reply
		}
		saved, _ = transition.Get("value").(*j.Object)
	}
	// A failed retention reply must retry the accepted result too. Skipping
	// this on a local retry could acknowledge a write whose saved outcome was
	// never transferred to the surviving lifetime.
	next.Set("saved", saved)
	if err := h.rememberPublicWrite(h.done, user, next); err != nil {
		return j.New("error", err.Error(), "next", next, "delay", 250)
	}
	if q.Get("command") == "recover" {
		q.Set("recoveryId", input.Get("callId"))
	}
	if q.Get("command") == "delete" && saved.Get("value") == true {
		if _, err := h.conversationAccess(user, j.New("command", "forget", "sessionId", q.Get("sessionId"))); err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
	}
	if slot := input.Get("request").(*j.Object).Get("grantSlot"); slot != nil {
		if _, err := h.conversationAccess(user, j.New("command", "finish", "sessionId", q.Get("sessionId"), "slot", slot, "result", saved.Get("value"), "background", input.Get("recovering") == true)); err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
	}
	if _, err := h.callback(h.done, "conversationChanges", user, j.New("fields", q, "result", saved)); err != nil {
		return j.New("error", err.Error(), "next", next, "delay", 250)
	}
	if saved.Get("value") == true {
		var err error
		switch q.Get("command") {
		case "clear":
			err = h.clearConversationExecution(h.done, user, stringValue(q.Get("sessionId")), objectValue(q.Get("stopTarget")))
		case "session-update":
			changes, _ := q.Get("changes").(*j.Object)
			if changes.Has("listening_mode") || changes.Has("archived") {
				h.wakeVoiceListener()
			}
		}
		if err != nil {
			return j.New("error", err.Error(), "next", next, "delay", 250)
		}
	}

	return j.New("result", saved.Get("value"))
}
