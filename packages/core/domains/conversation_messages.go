package domains

import (
	"context"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func positiveMessageID(value any) (float64, bool) {
	switch value.(type) {
	case float64, string:
	default:
		return 0, false
	}
	if text, ok := value.(string); ok && strings.TrimSpace(text) == "" {
		return 0, false
	}
	n, ok := j.Number(value).(float64)
	return n, ok && n > 0 && n <= 9007199254740991 && n == math.Trunc(n)
}

func messageRole(value any) error {
	if value != "user" && value != "assistant" {
		return failure{400, "Role must be one of: user, assistant"}
	}
	return nil
}

func (h *Handler) conversationMessages(r *http.Request, user string, fields *j.Object) (int, any, error) {
	switch r.Method {
	case "GET":
		value, err := h.conversationRead(fields, "messages")
		return 200, value, err
	case "POST", "PUT":
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		command := "append"
		if r.Method == "POST" {
			if !input.Has("content") {
				return 0, nil, failure{400, "Message content is required"}
			}
			if err := messageRole(input.Get("role")); err != nil {
				return 0, nil, err
			}
			fields.Merge(j.New("role", input.Get("role"), "content", input.Get("content"), "fallbackTitle", true))
		} else {
			command = "replace"
			messages, ok := input.Get("messages").([]any)
			if !ok {
				return 0, nil, failure{400, "messages must be an array"}
			}
			normalized := []any{}
			for index, value := range messages {
				message, ok := value.(*j.Object)
				label := "messages[" + j.String(float64(index)) + "]"
				if !ok {
					return 0, nil, failure{400, label + " must be an object"}
				}
				if !message.Has("content") {
					return 0, nil, failure{400, label + ".content is required"}
				}
				next := j.New("role", message.Get("role"), "content", message.Get("content"))
				if message.Has("id") {
					id, valid := positiveMessageID(message.Get("id"))
					if !valid {
						return 0, nil, failure{400, label + ".id must be a positive integer"}
					}
					next.Set("id", id)
				}
				if err := messageRole(message.Get("role")); err != nil {
					return 0, nil, err
				}
				normalized = append(normalized, next)
			}
			if input.Has("expectedLastMessageId") {
				expected := input.Get("expectedLastMessageId")
				if expected != nil {
					id, valid := positiveMessageID(expected)
					if !valid {
						return 0, nil, failure{400, "expectedLastMessageId must be a positive integer or null"}
					}
					expected = id
				}
				fields.Set("expectedLastMessageId", expected)
			}
			fields.Merge(j.New("messages", normalized, "foreground", true))
		}
		saved, err := h.conversationMutation(r.Context(), user, fields, command)
		if err != nil {
			return 0, nil, err
		}
		if saved == nil || saved == false {
			return 0, nil, failure{404, "Session not found"}
		}
		if command == "append" {
			message := saved.(*j.Object)
			return 200, j.New("id", message.Get("id"), "created_at", message.Get("created_at")), nil
		}
		messages, err := h.conversationRead(fields, "messages")
		if err != nil {
			return 0, nil, err
		}
		reactions, err := h.conversationRead(fields, "reactions")
		return 200, j.New("ok", true, "messages", messages, "reactions", reactions), err
	case "DELETE":
		fields.Set("foreground", true)
		saved, err := h.conversationMutation(r.Context(), user, fields, "clear")
		if err != nil {
			return 0, nil, err
		}
		if saved != true {
			return 0, nil, failure{404, "Session not found"}
		}
		return 200, j.New("ok", true), nil
	}
	return notFound()
}

var receiptToken = regexp.MustCompile(`^[a-f0-9]{64}$`)

func (h *Handler) conversationReadReceipts(r *http.Request, user string, fields, session, input *j.Object) (int, any, error) {
	hidden, err := h.conversationRead(fields.Copy().Merge(j.New("row", session)), "internal")
	if err != nil {
		return 0, nil, err
	}
	if hidden == true {
		return 0, nil, failure{404, "Session not found"}
	}

	messages, ok := input.Get("messages").([]any)
	if !ok {
		return 0, nil, failure{400, "messages must be an array of read receipts"}
	}
	receipts := []any{}
	for _, value := range messages {
		receipt, ok := value.(*j.Object)
		if !ok {
			return 0, nil, failure{400, "Invalid read receipt"}
		}
		id, valid := positiveMessageID(receipt.Get("id"))
		if !valid || !receiptToken.MatchString(stringValue(receipt.Get("token"))) {
			return 0, nil, failure{400, "Invalid read receipt"}
		}
		receipts = append(receipts, j.New("id", id, "token", receipt.Get("token")))
	}
	result, err := h.conversationState("read-state", fields.Copy().Merge(j.New("command", "acknowledge", "receipts", receipts)))
	if err != nil {
		return 0, nil, err
	}
	reply := result.(*j.Object)
	if reply.Get("changed") == true {
		if _, err := h.callback(context.WithoutCancel(r.Context()), "conversationReadChanged", user, j.New("sessionId", fields.Get("sessionId"))); err != nil {
			return 0, nil, err
		}
	}
	public, err := h.conversationRead(fields.Copy().Merge(j.New("row", session)), "public-session")
	return 200, j.New("session", public, "read", reply.Get("read")), err
}

func (h *Handler) reactionRoute(r *http.Request, user string, fields *j.Object) (int, any, error) {
	raw := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/messages/"), "/")[0]
	if decoded, err := url.PathUnescape(raw); err == nil {
		raw = decoded
	}
	id, ok := j.Number(raw).(float64)
	if !ok || math.IsInf(id, 0) || math.IsNaN(id) || id != math.Trunc(id) {
		return 0, nil, failure{400, "Invalid message id"}
	}
	fields.Set("messageId", id)
	switch r.Method {
	case "GET":
		value, err := h.conversationMutation(r.Context(), user, fields, "reaction-read")
		return 200, value, err
	case "PUT", "DELETE":
		if r.Method == "PUT" {
			input, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			if !slices.Contains([]string{"heart", "thumbs_up", "thumbs_down"}, stringValue(input.Get("type"))) {
				return 0, nil, failure{400, "type must be one of: heart, thumbs_up, thumbs_down"}
			}
			fields.Set("type", input.Get("type"))
		} else {
			fields.Set("remove", true)
		}
		saved, err := h.conversationMutation(r.Context(), user, fields, "reaction")
		if err != nil {
			return 0, nil, err
		}
		if r.Method == "PUT" && saved != true {
			return 0, nil, failure{404, "Message not found"}
		}
		return 200, j.New("ok", true), nil
	}
	return notFound()
}
