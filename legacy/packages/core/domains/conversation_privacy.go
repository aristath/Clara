package domains

import (
	"net/http"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) conversationPrivacy(r *http.Request, user string, fields *j.Object, endpoint string) (int, any, error) {
	if r.Method != "POST" && r.Method != "DELETE" {
		return notFound()
	}
	change := "public"
	password := any(nil)
	if r.Method == "POST" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		text, ok := input.Get("password").(string)
		if !ok || endpoint == "privacy" && text == "" {
			return 0, nil, failure{400, "Password is required"}
		}
		password = text
		change = "private"
		if endpoint == "unlock" {
			change = "unlock"
		}
	} else if endpoint == "unlock" {
		record, err := h.conversationRead(fields, "session")
		if err != nil {
			return 0, nil, err
		}
		if record == nil {
			return 0, nil, failure{404, "Session not found"}
		}
		change = "lock"
	}
	begun, err := h.conversationAccess(user, j.New("command", "begin", "sessionId", fields.Get("sessionId"), "change", change))
	if err != nil {
		return 0, nil, err
	}
	access, _ := begun.(*j.Object)
	finish := func(result *j.Object, failed bool) error {
		_, err := h.conversationAccess(user, j.New("command", "finish", "sessionId", fields.Get("sessionId"), "slot", access.Get("slot"), "result", result, "failed", failed))
		return err
	}
	q := fields.Copy().Merge(j.New("command", "prepare", "change", change, "password", password, "unlocked", access.Get("unlocked"), "now", float64(conversationTime(r.Context()).UnixMilli())))
	prepared, err := h.conversationState("privacy", q)
	if err != nil {
		_ = finish(nil, true)
		return 0, nil, err
	}
	preparation := prepared.(*j.Object)
	result, _ := preparation.Get("result").(*j.Object)
	if plan, ok := preparation.Get("plan").(*j.Object); ok {
		saved, err := h.conversationMutation(r.Context(), user, fields.Copy().Merge(j.New("plan", plan, "observed", plan.Get("observed"), "grantSlot", access.Get("slot"))), "privacy")
		if err != nil {
			_ = finish(nil, true)
			return 0, nil, err
		}
		result, _ = saved.(*j.Object)
	}
	if preparation.Get("plan") == nil {
		if err := finish(result, false); err != nil {
			return 0, nil, err
		}
	}
	if change == "unlock" && result.Get("value") == "invalid" {
		return 0, nil, failure{401, "Incorrect password"}
	}
	if change != "lock" && (result.Get("value") == false || result.Get("value") == "not_found") {
		return 0, nil, failure{404, "Session not found"}
	}
	value, err := h.conversationRead(fields, "get-public")
	return 200, value, err
}

func (h *Handler) conversationAccess(user string, q *j.Object) (any, error) {
	reply := h.conversations.Call(q.Copy().Merge(j.New("op", "access", "userId", user)), nil)
	if err := conversationFailure(reply); err != nil {
		return nil, err
	}
	return reply.Get("value"), nil
}
