package domains

import (
	"context"
	"fmt"
	"path/filepath"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginTopicTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "topic-prepare")
	return h.topicToolStep(ctx, q)
}

func (h *Handler) topicToolStep(ctx context.Context, q *j.Object) *j.Object {
	h.conversations.Observe(objectValue(q.Get("conversation")))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	if q.Get("stage") == "topic-notify" {
		if _, err := h.callback(context.WithoutCancel(ctx), "conversationAutonomyTimers", user, nil); err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		return h.retainToolReply(ctx, q, objectValue(q.Get("topicReply")))
	}
	fields := objectValue(q.Get("topicFields"))
	action := stringValue(q.Get("topicAction"))
	if q.Get("stage") == "topic-prepare" {
		args := objectValue(q.Get("args"))
		var err error
		action, err = h.toolString(args, "action", true)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		fields = j.New("action", "topic", "directory", filepath.Join(h.root, "subconscious-topics"))
		if action == "list" {
			reply := h.conversationToolCall(fields.Merge(j.New("command", "list")))
			if reply.Get("error") != nil {
				return h.retainConversationCallbackFailure(ctx, q, reply)
			}
			topics := []any{}
			for _, name := range values(reply.Get("result")) {
				topics = append(topics, j.New("name", name, "path", filepath.Join(stringValue(fields.Get("directory")), stringValue(name))))
			}
			return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("%d subconscious topics.", len(topics)), "data", j.New("topics", topics))))
		}
		name, err := h.toolString(args, "name", true)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		fields.Merge(j.New("name", name, "command", "path"))
		path := h.conversationToolCall(fields)
		if path.Get("error") != nil {
			return h.retainConversationCallbackFailure(ctx, q, path)
		}
		q.Set("topicPath", path.Get("result"))
		if action == "read" {
			reply := h.conversationToolCall(fields.Copy().Merge(j.New("command", "read")))
			if reply.Get("error") != nil {
				return h.retainConversationCallbackFailure(ctx, q, reply)
			}
			if reply.Get("result") == nil {
				return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("Subconscious topic '%s' does not exist", name)))
			}
			return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", reply.Get("result"), "data", j.New("name", name, "path", path.Get("result")))))
		}
		switch action {
		case "create", "update":
			content, ok := args.Get("content").(string)
			if !ok {
				_, err := h.toolString(args, "content", true)
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			fields.Merge(j.New("mutation", "write", "create", action == "create", "content", content))
		case "delete":
			fields.Set("mutation", "delete")
		default:
			return h.retainToolReply(ctx, q, j.New("error", "Unknown subconscious topic action"))
		}
		prepared := h.conversationToolCall(fields.Copy().Merge(j.New("command", "prepare")))
		if prepared.Get("error") != nil {
			return h.retainConversationCallbackFailure(ctx, q, prepared)
		}
		fields.Merge(j.New("command", fields.Get("mutation"), "before", prepared.Get("result"), "recovering", true))
		q.Merge(j.New("stage", "topic-call", "topicFields", fields, "topicAction", action))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	reply := h.conversationToolCall(fields)
	if reply.Get("error") != nil {
		return h.retainConversationCallbackFailure(ctx, q, reply)
	}
	name := stringValue(fields.Get("name"))
	data := j.New("name", name, "path", q.Get("topicPath"))
	text := fmt.Sprintf("Saved topic '%s'. Its current Markdown will be used on its next turn.", name)
	if action == "delete" {
		data.Set("deleted", reply.Get("result"))
		text = fmt.Sprintf("Topic '%s' does not exist.", name)
		if reply.Get("result") == true {
			text = fmt.Sprintf("Deleted topic '%s'.", name)
		}
	}
	q.Merge(j.New("settling", true, "stage", "topic-notify", "topicReply", j.New("result", j.New("ok", true, "text", text, "data", data))))
	return h.retainToolReply(ctx, q, j.New("next", q))
}
