package domains

import (
	"context"
	"fmt"
	"path/filepath"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginRestTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "rest-prepare")
	return h.restToolStep(ctx, q)
}

func (h *Handler) restToolStep(ctx context.Context, q *j.Object) *j.Object {
	h.conversations.Observe(objectValue(q.Get("conversation")))
	h.conversations.ObserveSummaries(objectValue(q.Get("sessionSummaries")))
	h.conversations.BindHost(stringValue(q.Get("executionHost")))
	if q.Get("stage") == "rest-prepare" {
		user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
		data := objectValue(q.Get("context"))
		var run *j.Object
		if truthy(data.Get("sessionId")) {
			value, err := h.callback(context.WithoutCancel(ctx), "conversationContext", user, j.New("sessionId", data.Get("sessionId")))
			if err != nil {
				return h.retainToolReply(ctx, q, j.New("error", err.Error(), "next", q, "delay", 250, "retryable", true))
			}
			live := objectValue(value)
			if !live.Has("run") {
				return h.retainToolReply(ctx, q, j.New("error", "Live conversation run state is unavailable", "next", q, "delay", 250, "retryable", true))
			}
			run = objectValue(live.Get("run"))
		}
		fields := j.New("action", "rest-tool", "command", "request", "directory", q.Get("directory"), "userDirectory", filepath.Join(h.root, "users", user), "userId", user, "sessionId", data.Get("sessionId"), "runStatus", run.Get("status"), "runCreatedAt", run.Get("createdAt"), "invocationId", data.Get("invocationId"), "minutes", objectValue(q.Get("args")).Get("minutes"), "now", q.Get("now"))
		q.Merge(j.New("stage", "rest-call", "restFields", fields))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	reply := h.conversationToolCall(objectValue(q.Get("restFields")))
	if reply.Get("error") != nil {
		return h.retainConversationCallbackFailure(ctx, q, reply)
	}
	minutes := reply.Get("result")
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Rest choice saved: %s minutes. The configured minimum interval also applies after this cycle and its tool work finish. The next wake time is not known yet. This choice applies once.", j.String(minutes)), "data", j.New("minutes", minutes, "next_wake_at", nil))))
}
