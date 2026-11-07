package domains

import (
	"context"
	"fmt"
	"path/filepath"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Thought decisions and writes remain in the existing conversation owner. The
// invocation retains only its frozen request and pending subscription delivery.
func (h *Handler) beginThoughtTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "thought-prepare")
	return h.thoughtToolStep(ctx, q)
}

func (h *Handler) thoughtToolStep(ctx context.Context, q *j.Object) *j.Object {
	h.conversations.Observe(objectValue(q.Get("conversation")))
	h.conversations.ObserveSummaries(objectValue(q.Get("sessionSummaries")))
	h.conversations.BindHost(stringValue(q.Get("executionHost")))
	name := stringValue(q.Get("op"))
	args, data := objectValue(q.Get("args")), objectValue(q.Get("context"))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	fields := objectValue(q.Get("thoughtFields"))
	if q.Get("stage") == "thought-prepare" {
		fields = j.New("action", "thought", "directory", filepath.Join(h.root, "users", "clara", "chats"), "now", q.Get("now"))
		content := ""
		var err error
		if name == "inner_thought_start" || name == "inner_thought_return" {
			if name == "inner_thought_start" && truthy(data.Get("profile")) && data.Get("profile") != "chat" {
				return h.retainToolReply(ctx, q, j.New("error", "Private thoughts start only from a foreground conversation."))
			}
			content, err = h.toolString(args, "content", true)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
		}
		id := stringValue(data.Get("sessionId"))
		switch name {
		case "inner_thought_start":
			fields.Merge(j.New("command", "prepare-start", "content", content, "userId", user, "sourceDirectory", q.Get("directory"), "sessionId", data.Get("sessionId"), "messageId", data.Get("messageId"), "invocationId", data.Get("invocationId")))
		case "inner_thought_sessions":
			if user != "clara" || data.Get("profile") != "inner_autonomy" {
				return h.retainToolReply(ctx, q, j.New("error", "Available only during self-directed time."))
			}
			if !args.Has("session_id") {
				fields.Set("command", "list")
				break
			}
			id, err = h.toolString(args, "session_id", true)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			fields.Merge(j.New("id", id, "command", "resume"))
		default:
			if user != "clara" || id == "" {
				return h.retainToolReply(ctx, q, j.New("error", "Available only in a private thought-specific session."))
			}
			fields.Merge(j.New("id", id, "command", map[string]string{"inner_thought_return": "return", "inner_thought_terminate": "terminate", "inner_thought_source": "source-context"}[name]))
			if name == "inner_thought_return" {
				fields.Set("text", content)
			}
		}
		command := fields.Get("command")
		if command == "return" || command == "terminate" || command == "source-context" || command == "resume" {
			stateReply := h.conversationToolCall(fields.Copy().Merge(j.New("command", "state")))
			if stateReply.Get("error") != nil {
				return h.retainConversationCallbackFailure(ctx, q, stateReply)
			}
			state := objectValue(stateReply.Get("result"))
			if command != "resume" && state == nil {
				return h.retainToolReply(ctx, q, j.New("error", "Available only in a private thought-specific session."))
			}
			if command != "terminate" {
				source := objectValue(state.Get("source"))
				if source != nil {
					sourceUser, e := h.userID(stringValue(source.Get("userId")))
					if e != nil || stringValue(source.Get("userId")) == "" {
						return h.retainToolReply(ctx, q, fileReply(nil, fmt.Errorf("Private thought source user is invalid; its conversation was preserved")))
					}
					fields.Merge(j.New("observedSource", source, "sourceDirectory", filepath.Join(h.root, "users", sourceUser, "chats")))
				}
				fields.Set("observedRunId", state.Get("lastRunId"))
				if command == "resume" && state.Get("status") == "paused" {
					fields.Set("recovering", true)
				}
			}
		}
		q.Set("thoughtFields", fields)
		q.Set("stage", "thought-call")
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	if q.Get("stage") == "thought-notify" {
		notices := values(q.Get("thoughtNotices"))
		if len(notices) != 0 {
			notice := objectValue(notices[0])
			if _, err := h.callback(context.WithoutCancel(ctx), "conversationChanges", stringValue(notice.Get("user")), notice.Without("user")); err != nil {
				return h.retainConversationCallbackFailure(ctx, q, fileReply(nil, err))
			}
			q.Set("thoughtNotices", notices[1:])
			return h.retainToolReply(ctx, q, j.New("next", q))
		}
		if q.Get("thoughtListAfter") == true {
			q.Del("thoughtListAfter")
			q.Del("thoughtReply")
			fields = fields.Without("id", "observedSource", "observedRunId", "sourceDirectory", "recovering")
			fields.Set("command", "list")
			q.Set("thoughtFields", fields)
			q.Set("stage", "thought-call")
			return h.retainToolReply(ctx, q, j.New("next", q))
		}
		return h.retainToolReply(ctx, q, objectValue(q.Get("thoughtReply")))
	}
	reply := h.conversationToolCall(fields)
	if reply.Get("error") != nil && (reply.Get("storage") == true || reply.Get("retry") == true || stringValue(reply.Get("historyError")) != "") {
		fields.Set("recovering", true)
		return h.retainConversationCallbackFailure(ctx, q, reply)
	}
	command := fields.Get("command")
	if reply.Get("error") == nil && command == "prepare-start" {
		// Replayed creation must reconcile the same accepted private conversation,
		// including a lost reply followed by an edit to its originating action.
		fields.Merge(j.New("command", "start", "recovering", true))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	result := reply
	if reply.Get("error") == nil {
		text := ""
		switch command {
		case "start":
			result = j.New("result", j.New("ok", true, "text", "Thought saved for private reflection.", "data", j.New("status", "pending", "session_id", reply.Get("result"))))
		case "return":
			text = "Reflection saved for the originating conversation; private session archived."
		case "terminate":
			text = "Private thought session archived."
		case "source-context":
			text = stringValue(reply.Get("result"))
		case "list":
			text = string(j.Encode(reply.Get("result")))
		}
		if command != "start" {
			result = j.New("result", j.New("ok", true, "text", text))
		}
	}
	if (command == "source-context" || command == "list") || (reply.Get("error") != nil && reply.Get("changed") != true) {
		return h.retainToolReply(ctx, q, result)
	}
	id := fields.Get("id")
	if command == "start" {
		id = reply.Get("result")
	}
	changes := j.New("changed", []any{id})
	if command == "start" {
		changes.Set("finalized", []any{id})
	}
	notices := []any{j.New("user", "clara", "fields", j.New("directory", fields.Get("directory")), "result", changes)}
	if command == "return" && reply.Get("error") == nil {
		source := objectValue(fields.Get("observedSource"))
		notices = append(notices, j.New("user", source.Get("userId"), "fields", j.New("directory", fields.Get("sourceDirectory")), "result", j.New("changed", []any{source.Get("sessionId")})))
	}
	q.Merge(j.New("settling", true, "stage", "thought-notify", "thoughtNotices", notices, "thoughtReply", result))
	if command == "resume" && reply.Get("error") == nil {
		q.Set("thoughtListAfter", true)
	}
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) retainConversationCallbackFailure(ctx context.Context, q, reply *j.Object) *j.Object {
	if reply.Get("storage") == true || reply.Get("retry") == true || stringValue(reply.Get("historyError")) != "" || q.Get("stage") == "thought-notify" {
		return h.retainToolReply(ctx, q, reply.Copy().Merge(j.New("next", q, "delay", 250, "retryable", true)))
	}
	return h.retainToolReply(ctx, q, reply)
}
