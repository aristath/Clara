package domains

import (
	"context"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginNotificationTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "notification-prepare")
	return h.notificationToolStep(ctx, q)
}

func (h *Handler) notificationToolStep(ctx context.Context, q *j.Object) *j.Object {
	h.conversations.Observe(objectValue(q.Get("conversation")))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	fields := objectValue(q.Get("notificationFields"))
	if q.Get("stage") == "notification-prepare" {
		message, err := h.toolString(objectValue(q.Get("args")), "message", true)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		key := objectValue(q.Get("context")).Get("invocationId")
		if key == nil {
			key = uuid()
		}
		fields = j.New("action", "notification", "command", "prepare-post", "directory", q.Get("directory"), "message", j.Trim(message), "key", key, "now", q.Get("now"), "userId", user)
		prepared := h.conversationToolCall(fields)
		if prepared.Get("error") != nil {
			return h.retainConversationCallbackFailure(ctx, q, prepared)
		}
		fields.Merge(objectValue(prepared.Get("result"))).Merge(j.New("command", "post", "recovering", true))
		q.Merge(j.New("stage", "notification-call", "notificationFields", fields))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	if q.Get("stage") == "notification-call" {
		reply := h.conversationToolCall(fields)
		if reply.Get("error") != nil {
			return h.retainConversationCallbackFailure(ctx, q, reply)
		}
		q.Merge(j.New("settling", true, "stage", "notification-notify", "notificationResult", reply.Get("result")))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	result := objectValue(q.Get("notificationResult"))
	if q.Get("stage") == "notification-notify" {
		changes := j.New("changed", []any{"system_notifications"})
		if result.Get("posted") == true {
			changes.Merge(j.New("finalized", []any{"system_notifications"}, "readUpdated", []any{"system_notifications"}))
		}
		if _, err := h.callback(context.WithoutCancel(ctx), "conversationChanges", user, j.New("fields", fields, "result", changes)); err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		q.Set("stage", "notification-result")
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	text, err := h.llmString("tool_results.notification.sent", nil)
	if err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", text, "data", j.New("messageId", result.Get("messageId")))))
}
