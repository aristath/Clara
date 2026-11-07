package domains

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Conversation tools reuse the existing receipt in the live execution host.
// No native record lock is held across receipt or subscription callbacks.
func (h *Handler) retainConversationTool(user string, next *j.Object, problem error) *j.Object {
	next.Set("conversation", h.conversations.Checkpoint())
	next.Set("sessionSummaries", h.conversations.SummaryCheckpoint())
	if err := h.rememberPublicWrite(h.done, user, next.Copy()); err != nil {
		problem = errors.Join(problem, err)
	}
	reply := j.New("next", next)
	if problem != nil {
		reply.Set("error", problem.Error())
		reply.Set("delay", 250)
	}
	return reply
}

func (h *Handler) conversationToolWrite(user string, input *j.Object) *j.Object {
	name := stringValue(input.Get("op"))
	next := input.Copy()
	saved := input.Get("saved")
	if saved == nil {
		plan := objectValue(input.Get("plan"))
		q := j.New("directory", input.Get("directory"), "userId", user)
		if name == "create_chat" {
			if plan == nil {
				args := objectValue(input.Get("args"))
				title, err := h.toolString(args, "title", true)
				if err != nil {
					return fileReply(nil, err)
				}
				message, err := h.toolString(args, "message", true)
				if err != nil {
					return fileReply(nil, err)
				}
				title, message = j.Trim(title), j.Trim(message)
				if len(j.CodeUnits(title)) > 160 {
					return j.New("error", "title must not exceed 160 characters")
				}
				if len(j.CodeUnits(message)) > 8000 {
					return j.New("error", "message must not exceed 8000 characters")
				}
				id := ""
				if input.Has("createId") {
					id = stringValue(input.Get("createId"))
				} else if invocation := objectValue(input.Get("context")).Get("invocationId"); truthy(invocation) {
					id = fmt.Sprintf("clara_%x", sha256.Sum256(j.Encode([]any{user, invocation})))[:38]
				}
				next.Set("createId", id)
				if user == "clara" {
					user = h.defaultUser
				}
				if user == "clara" {
					return j.New("error", "A user account is required to receive a new chat")
				}
				value, err := h.callback(h.done, "conversationContext", user, j.New())
				if err != nil {
					return h.retainConversationTool(stringValue(input.Get("user")), next, err)
				}
				live := objectValue(value)
				if stringValue(live.Get("directory")) == "" {
					return h.retainConversationTool(user, next, errors.New("Conversation directory is unavailable"))
				}
				next.Set("user", user)
				next.Set("directory", live.Get("directory"))
				next.Set("notify", live.Get("notify") != false)
				q = j.New("directory", next.Get("directory"), "userId", user, "command", name, "sessionId", id, "title", title, "message", message, "now", float64(time.Now().UnixMilli()))
			} else {
				q.Merge(j.New("command", name, "plan", plan))
			}
			q.Set("updateReadState", next.Get("notify") != false)
		} else if name == "conversation_memory_write" {
			if plan != nil {
				q = plan.Copy()
			} else {
				args, ctx := objectValue(input.Get("args")), objectValue(input.Get("context"))
				id := stringValue(ctx.Get("sessionId"))
				if j.Trim(id) == "" {
					return j.New("error", "Conversation memory requires an active chat session")
				}
				content, ok := args.Get("content").(string)
				if !ok {
					_, err := h.toolString(args, "content", true)
					return fileReply(nil, err)
				}
				q.Merge(j.New("command", "prepare-write", "sessionId", id, "content", content))
			}
			q.Set("action", "working-memory")
		} else {
			id := ""
			if plan == nil {
				args := objectValue(input.Get("args"))
				if _, err := h.toolString(args, "path", true); err != nil {
					return fileReply(nil, err)
				}
				target := h.conversationToolCall(q.Copy().Merge(j.New("command", "chat_write_target", "args", args)))
				if target.Get("error") != nil {
					return target
				}
				id = stringValue(objectValue(target.Get("result")).Get("id"))
				q.Merge(j.New("command", name, "args", args, "notify", input.Get("notify")))
			} else {
				id = stringValue(plan.Get("id"))
				q.Merge(j.New("command", name, "plan", plan))
			}
			running, err := h.callback(h.done, "conversationRunState", user, j.New("sessionId", id))
			if err != nil {
				return h.retainConversationTool(user, next, err)
			}
			q.Set("running", running == true)
		}
		q.Set("recovering", input.Get("recovering") == true)
		reply := h.conversationToolCall(q)
		if reply.Get("error") != nil {
			if reply.Get("storage") == true || reply.Get("retry") == true {
				next.Set("recovering", true)
				return h.retainConversationTool(user, next, errors.New(stringValue(reply.Get("error"))))
			}
			return reply
		}
		if plan == nil {
			next.Set("plan", reply.Get("result"))
			next.Del("recovering")
		} else {
			result := reply.Get("result")
			if name == "conversation_memory_write" {
				result = true
			}
			next.Set("saved", result)
			next.Set("settling", true)
			next.Del("plan")
		}
		next.Del("args") // The native plan is the sole retained write intent.
		return h.retainConversationTool(user, next, nil)
	}
	var result any
	if name == "conversation_memory_write" {
		text, err := h.llmString("tool_results.working_memory.saved", nil)
		if err != nil {
			return h.retainConversationTool(user, next, err)
		}
		result = j.New("ok", true, "text", text)
	} else {
		accepted := objectValue(saved)
		result = accepted.Get("result")
		if input.Get("notified") != true {
			if _, err := h.callback(h.done, "conversationChanges", user, j.New("fields", accepted.Get("fields"), "result", accepted.Get("changes"))); err != nil {
				return h.retainConversationTool(user, next, err)
			}
			next.Set("notified", true)
			return h.retainConversationTool(user, next, nil)
		}
	}
	if input.Get("toolInvocation") == nil {
		if err := h.forgetPublicWrite(h.done, user, stringValue(input.Get("callId"))); err != nil {
			return h.retainConversationTool(user, next, err)
		}
	}
	return j.New("result", result)
}
