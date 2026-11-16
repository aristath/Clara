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
		run, err := h.conversationRun(context.WithoutCancel(ctx), stringValue(user), stringValue(data.Get("sessionId")))
		if err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		fields := j.New("action", "follow-up", "command", "request", "directory", q.Get("directory"), "id", data.Get("sessionId"), "messageId", data.Get("messageId"), "invocationId", data.Get("invocationId"), "seconds", objectValue(q.Get("args")).Get("seconds"), "userId", user, "run", run)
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
