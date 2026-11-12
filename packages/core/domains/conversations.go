package domains

import (
	"context"
	"errors"
	"log"
	"math"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func conversationRoutePath(path string) bool {
	if path == "/api/sessions" {
		return true
	}
	parts := strings.Split(strings.TrimPrefix(path, "/api/sessions/"), "/")
	if strings.HasPrefix(path, "/api/sessions/") && parts[0] != "" {
		return len(parts) == 1 || len(parts) == 2 && slices.Contains([]string{"messages", "reactions", "read", "privacy", "unlock", "context-summaries", "compact", "compaction", "export"}, parts[1])
	}
	parts = strings.Split(strings.TrimPrefix(path, "/api/messages/"), "/")
	return strings.HasPrefix(path, "/api/messages/") && len(parts) == 2 && parts[0] != "" && parts[1] == "reaction"
}

func (h *Handler) conversationState(action string, fields *j.Object) (any, error) {
	q := j.New("op", "autonomy", "action", action).Merge(fields)
	reply := h.conversations.Call(q, nil)
	if reply.Get("error") != nil {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	transition, _ := reply.Get("value").(*j.Object)
	if err := conversationFailure(transition); err != nil {
		return nil, err
	}
	if action == "queue" && fields.Get("command") == "accept" {
		h.wakeChatQueue(stringValue(fields.Get("directory")))
	}

	return transition.Get("value"), nil
}

func (h *Handler) conversationRead(fields *j.Object, command string) (any, error) {
	return h.conversationState("application", fields.Copy().Merge(j.New("command", command)))
}

func (h *Handler) conversationSnapshot(ctx context.Context, user string) (*j.Object, error) {
	state := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user)
	if err := h.bindConversationExecution(ctx); err != nil {
		return nil, err
	}
	recovered, err := h.liveRuns.RecoverDirectory(user, stringValue(state.Get("directory")), func(q *j.Object) (*j.Object, error) {
		value, err := h.publishConversationMutation(ctx, user, q)
		return objectValue(value), err
	})
	if err != nil {
		return nil, err
	}
	for _, value := range values(recovered.Get("diagnostics")) {
		row := objectValue(value)
		log.Printf("Chat %s.md recovery deferred: %s", stringValue(row.Get("id")), stringValue(row.Get("error")))
	}
	runs, err := h.liveRuns.Running(user)
	for err != nil {
		var pending *conversations.JobStorageError
		if !errors.As(err, &pending) {
			return nil, err
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
		runs, err = h.liveRuns.Running(user)
	}
	sessions := []any{}
	for _, value := range runs {
		sessions = append(sessions, objectValue(value).Get("sessionId"))
	}
	state.Set("runningSessions", sessions)
	return state, nil
}

func (h *Handler) conversationMutation(ctx context.Context, user string, fields *j.Object, command string) (any, error) {
	q := fields.Copy().Merge(j.New("command", command, "now", float64(conversationTime(ctx).UnixMilli()), "updateReadState", true))
	if command != "delete" {
		preparation, err := h.conversationState("prepare-mutation", q)
		if err != nil {
			return nil, err
		}
		prepared := preparation.(*j.Object)
		if result, ok := prepared.Get("result").(*j.Object); ok {
			return result.Get("value"), nil
		}
		q = prepared.Get("request").(*j.Object)
	}
	if command == "clear" {
		target, err := h.conversationStopTarget(user, stringValue(q.Get("sessionId")), false)
		if err != nil {
			return nil, err
		}
		q.Set("stopTarget", target)
	}
	if command == "replace" {
		running, err := h.conversationRun(ctx, user, stringValue(q.Get("sessionId")))
		if err != nil {
			return nil, err
		}
		q.Set("running", running != nil)
	}
	if slices.Contains([]string{"title-repairs", "title-input", "history-target", "reaction-target", "reaction-read"}, command) {
		result, err := h.conversationState("mutation", q)
		if err != nil {
			return nil, err
		}
		return result.(*j.Object).Get("value"), nil
	}
	return h.publishConversationMutation(ctx, user, q)

}

func (h *Handler) conversationRoute(r *http.Request, user string) (int, any, error) {
	if !conversationMethod(r.Method, r.URL.Path) {
		return notFound()
	}
	fields, err := h.conversationSnapshot(r.Context(), user)
	if err != nil {
		return 0, nil, err
	}
	path := r.URL.Path
	if path == "/api/sessions" {
		switch r.Method {
		case "GET":
			targets, err := h.conversationMutation(r.Context(), user, fields, "title-repairs")
			if err != nil {
				return 0, nil, err
			}
			if list, ok := targets.([]any); ok && len(list) > 0 {
				if _, err := h.conversationMutation(r.Context(), user, fields.Copy().Merge(j.New("targets", list)), "repair-titles"); err != nil {
					return 0, nil, err
				}
			}
			fields.Set("archived", r.URL.Query().Get("archived") == "1" || r.URL.Query().Get("archived") == "true")
			listening := r.URL.Query().Get("listening")
			fields.Set("listeningOnly", listening == "1" || listening == "true")
			requested, _ := j.Number(r.URL.Query().Get("limit")).(float64)
			limited := !math.IsInf(requested, 0) && !math.IsNaN(requested) && requested >= 1
			if limited {
				requested = math.Floor(requested)
				fields.Set("limit", requested+1)
			}
			value, err := h.conversationRead(fields, "list")
			if err != nil {
				return 0, nil, err
			}
			rows := value.([]any)
			more := limited && float64(len(rows)) > requested
			if more {
				rows = rows[:int(requested)]
			}
			return 200, sessionListResponse{rows: rows, more: more}, nil
		case "POST":
			input, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			fields.Set("sessionId", uuid())
			fields.Set("name", input.Get("name"))
			if _, err := h.conversationMutation(r.Context(), user, fields, "create"); err != nil {
				return 0, nil, err
			}
			value, err := h.conversationRead(fields, "get-public")
			if err == nil && value == nil {
				err = failure{404, "Session not found"}
			}
			return 201, value, err
		}
		return notFound()
	}
	if strings.HasPrefix(path, "/api/messages/") {
		return h.reactionRoute(r, user, fields)
	}
	parts := strings.Split(strings.TrimPrefix(path, "/api/sessions/"), "/")
	id, err := url.PathUnescape(parts[0])
	if err != nil {
		id = parts[0]
	}
	fields.Set("sessionId", id)
	running, _ := fields.Get("runningSessions").([]any)
	fields.Set("running", slices.Contains(running, any(id)))
	if len(parts) == 2 && (parts[1] == "privacy" || parts[1] == "unlock") {
		return h.conversationPrivacy(r, user, fields, parts[1])
	}
	if len(parts) == 1 && r.Method == "GET" {
		value, err := h.conversationRead(fields, "get-public")
		if err != nil {
			return 0, nil, err
		}
		if value == nil {
			return 0, nil, failure{404, "Session not found"}
		}
		return 200, value, nil
	}
	var input *j.Object
	if len(parts) == 1 && r.Method == "PUT" || len(parts) == 2 && parts[1] == "read" && r.Method == "POST" {
		input, err = body(r)
		if err != nil {
			return 0, nil, err
		}
	}
	record, err := h.conversationRead(fields, "session")
	if err != nil {
		return 0, nil, err
	}
	if record == nil {
		return 0, nil, failure{404, "Session not found"}
	}
	session := record.(*j.Object)
	if len(parts) == 1 {
		switch r.Method {
		case "PUT":
			changes, err := h.sessionChanges(input, session)
			if err != nil {
				return 0, nil, err
			}
			guarded := false
			for _, key := range []string{"name", "listening_mode", "advanced_tools_enabled", "reasoning_effort", "chat_brain"} {
				guarded = guarded || changes.Has(key)
			}
			if guarded {
				if err := h.conversationUnlocked(fields, session); err != nil {
					return 0, nil, err
				}
			}
			fields.Set("changes", changes)
			saved, err := h.conversationMutation(r.Context(), user, fields, "session-update")
			if err != nil {
				return 0, nil, err
			}
			if saved == nil {
				return 0, nil, failure{404, "Session not found"}
			}
			value, err := h.conversationRead(fields, "get-public")
			if err == nil && value == nil {
				err = failure{404, "Session not found"}
			}
			return 200, value, err
		case "DELETE":

			saved, err := h.conversationMutation(r.Context(), user, fields, "delete")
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
	endpoint := parts[1]
	if endpoint == "reactions" && r.Method == "GET" {
		value, err := h.conversationRead(fields, "reactions")
		return 200, value, err
	}
	if err := h.conversationUnlocked(fields, session); err != nil {
		return 0, nil, err
	}
	switch endpoint {
	case "compaction":
		if r.Method == "POST" {
			return 202, j.New("queued", false), nil
		}
	case "export":
		return h.conversationExport(r, fields, session)
	case "context-summaries":
		if r.Method == "GET" {
			return 200, []any{}, nil
		}
	case "compact":
		if r.Method == "POST" {
			return 0, nil, failure{410, "Context uses a rolling window; conversation files are never compacted"}
		}
	case "messages":
		return h.conversationMessages(r, user, fields)
	case "read":
		if r.Method == "POST" {
			return h.conversationReadReceipts(r, user, fields, session, input)
		}
	}
	return notFound()
}

func (h *Handler) conversationUnlocked(fields, record *j.Object) error {
	value, err := h.conversationState("privacy", fields.Copy().Merge(j.New("command", "locked", "row", record)))
	if err != nil {
		return err
	}
	if value == true {
		return failure{423, "Session is locked"}
	}
	fields.Set("requireUnlocked", true)
	return nil
}

func (h *Handler) sessionChanges(input, session *j.Object) (*j.Object, error) {
	changes := j.New()
	for _, key := range []string{"name", "agent_id", "archived", "listening_mode", "advanced_tools_enabled", "reasoning_effort", "chat_brain"} {
		if input.Has(key) {
			changes.Set(key, input.Get(key))
		}
	}
	if changes.Has("chat_brain") && changes.Get("chat_brain") != "normal" && changes.Get("chat_brain") != "subconscious" {
		return nil, failure{400, "chat_brain must be normal or subconscious"}
	}
	if changes.Has("reasoning_effort") && changes.Get("reasoning_effort") != nil {
		reply := h.settings.Call(j.New("op", "load-device", "devicePath", filepath.Join(h.root, "shared/settings.json")))
		if reply.Get("error") != nil {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		configured, _ := reply.Get("result").(*j.Object)
		levels, _ := configured.Get("reasoningLevels").([]any)
		valid := slices.Contains(levels, changes.Get("reasoning_effort")) || len(levels) > 0 && changes.Get("reasoning_effort") == "off"
		if !valid {
			return nil, failure{400, "reasoning_effort must be off, a configured level, or null"}
		}
	}
	for _, key := range []string{"advanced_tools_enabled", "archived"} {
		if changes.Has(key) {
			if _, ok := changes.Get(key).(bool); !ok {
				return nil, failure{400, key + " must be a boolean"}
			}
		}
	}
	if changes.Has("listening_mode") && !slices.Contains([]string{"disabled", "wake", "always-on"}, stringValue(changes.Get("listening_mode"))) {
		return nil, failure{400, "listening_mode must be disabled, wake or always-on"}
	}
	if changes.Has("listening_mode") && changes.Get("listening_mode") != "disabled" && (changes.Get("archived") == true || j.Number(session.Get("archived_at")) != float64(0) && session.Get("archived_at") != nil && changes.Get("archived") != false) {
		return nil, failure{400, "Unarchive this chat before enabling listening"}
	}
	if changes.Has("name") {
		text, err := requireText(changes.Get("name"), "name")
		if err != nil {
			return nil, err
		}
		changes.Set("name", j.Trim(text))
	}
	if changes.Has("agent_id") && changes.Get("agent_id") != nil {
		if _, ok := changes.Get("agent_id").(string); !ok {
			return nil, failure{400, "agent_id must be a string or null"}
		}
	}
	return changes, nil
}

type conversationTimeKey struct{}

// WithConversationTime supplies a controlled clock for disposable boundary tests.
func WithConversationTime(ctx context.Context, now time.Time) context.Context {
	return context.WithValue(ctx, conversationTimeKey{}, now)
}
func conversationTime(ctx context.Context) time.Time {
	if now, ok := ctx.Value(conversationTimeKey{}).(time.Time); ok {
		return now
	}
	return time.Now()
}

func conversationMethod(method, path string) bool {
	route := path
	if strings.HasPrefix(path, "/api/messages/") {
		route = "/api/messages/[id]/reaction"
	} else if strings.HasPrefix(path, "/api/sessions/") {
		parts := strings.Split(strings.TrimPrefix(path, "/api/sessions/"), "/")
		route = "/api/sessions/[id]"
		if len(parts) == 2 {
			route += "/" + parts[1]
		}
	}
	switch method + " " + route {
	case "GET /api/sessions", "POST /api/sessions",
		"GET /api/sessions/[id]", "PUT /api/sessions/[id]", "DELETE /api/sessions/[id]",
		"GET /api/sessions/[id]/messages", "POST /api/sessions/[id]/messages", "PUT /api/sessions/[id]/messages", "DELETE /api/sessions/[id]/messages",
		"GET /api/sessions/[id]/export",
		"GET /api/sessions/[id]/reactions", "POST /api/sessions/[id]/read",
		"POST /api/sessions/[id]/privacy", "DELETE /api/sessions/[id]/privacy",
		"POST /api/sessions/[id]/unlock", "DELETE /api/sessions/[id]/unlock",
		"GET /api/sessions/[id]/context-summaries", "POST /api/sessions/[id]/compact", "POST /api/sessions/[id]/compaction",
		"GET /api/messages/[id]/reaction", "PUT /api/messages/[id]/reaction", "DELETE /api/messages/[id]/reaction":
		return true
	}
	return false
}

type sessionListResponse struct {
	rows []any
	more bool
}
