package domains

import (
	"context"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginFollowUpTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "follow-up-prepare")
	return h.followUpToolStep(ctx, q)
}

func (h *Handler) followUpToolStep(ctx context.Context, q *j.Object) *j.Object {
	h.conversations.Observe(objectValue(q.Get("conversation")))
	h.conversations.BindHost(stringValue(q.Get("executionHost")))
	if q.Get("stage") == "follow-up-prepare" {
		data := objectValue(q.Get("context"))
		if !truthy(data.Get("sessionId")) || !truthy(data.Get("messageId")) || !truthy(data.Get("invocationId")) {
			return h.retainToolReply(ctx, q, j.New("error", "Follow-up requires its source response and runtime invocation identity"))
		}
		user := objectValue(q.Get("toolInvocation")).Get("user")
		value, err := h.callback(context.WithoutCancel(ctx), "conversationContext", stringValue(user), j.New("sessionId", data.Get("sessionId")))
		if err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		live := objectValue(value)
		if !live.Has("run") {
			return h.waitRequestTool(ctx, q, j.New("error", "Live conversation run state is unavailable"))
		}
		fields := j.New("action", "follow-up", "command", "request", "directory", q.Get("directory"), "id", data.Get("sessionId"), "messageId", data.Get("messageId"), "invocationId", data.Get("invocationId"), "seconds", objectValue(q.Get("args")).Get("seconds"), "userId", user, "run", live.Get("run"))
		q.Merge(j.New("stage", "follow-up-call", "followUpFields", fields))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	reply := h.conversationToolCall(objectValue(q.Get("followUpFields")))
	if reply.Get("error") != nil {
		return h.retainConversationCallbackFailure(ctx, q, reply)
	}
	seconds := reply.Get("result")
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Follow-up scheduled: %ss after this turn finishes.", j.String(seconds)), "data", j.New("seconds", seconds, "due_at", nil))))
}
