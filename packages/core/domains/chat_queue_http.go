package domains

import (
	"context"
	"math"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

var chatRequestID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,120}$`)

func chatQueuePath(path string) bool { return path == "/api/chat/queue" || path == "/api/chat/steer" }

func queueHTTPFailure(err error) error {
	if err != nil && err.Error() == "requestId was already used for a different message" {
		return failure{409, err.Error()}
	}
	return err
}

func queuedMessageView(row, run *j.Object) (*j.Object, error) {
	content, err := j.Decode([]byte(stringValue(row.Get("content"))))
	if err != nil {
		return nil, conversations.JobStorageUnavailable("Accepted queue content is unreadable; recovery will retry")
	}
	phase := any(nil)
	if row.Get("status") == "running" && run.Get("status") == "running" && run.Get("id") == row.Get("run_id") && run.Get("sessionId") == row.Get("session_id") {
		phase = run.Get("phase")
	}
	return j.New("id", row.Get("id"), "requestId", row.Get("request_id"), "sessionId", row.Get("session_id"), "content", conversations.NormalizeContent(content), "status", row.Get("status"), "messageId", row.Get("message_id"), "runId", row.Get("run_id"), "phase", phase, "error", row.Get("error"), "createdAt", row.Get("created_at")), nil
}

func (h *Handler) queuedChatState(ctx context.Context, user string, fields *j.Object) (*j.Object, error) {
	run, err := h.conversationRun(ctx, user, stringValue(fields.Get("sessionId")))
	if err != nil {
		return nil, err
	}
	if run.Get("status") != "running" {
		run = nil
	}
	rows, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "visible")))
	if err != nil {
		return nil, err
	}
	pending := []any{}
	add := func(id any) {
		if !slices.Contains(pending, id) {
			pending = append(pending, id)
		}
	}
	if run != nil {
		for _, raw := range values(run.Get("steeringQueue")) {
			add(objectValue(raw).Get("messageId"))
		}
		steers, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "steers", "runId", run.Get("id"))))
		if err != nil {
			return nil, err
		}
		for _, id := range values(steers) {
			add(id)
		}
		for _, raw := range values(run.Get("streamEvents")) {
			event := objectValue(raw)
			if event.Get("type") == "steer" {
				for _, id := range values(event.Get("deliveredIds")) {
					pending = slices.DeleteFunc(pending, func(v any) bool { return v == id })
				}
			}
		}
	}
	messages := []any{}
	for _, raw := range values(rows) {
		message, err := queuedMessageView(objectValue(raw), run)
		if err != nil {
			return nil, err
		}
		messages = append(messages, message)
	}
	revision := h.conversations.Call(j.New("op", "fingerprint", "directory", fields.Get("directory"), "id", fields.Get("sessionId")), nil)
	if err := conversationFailure(revision); err != nil {
		return nil, err
	}
	var current any
	if run != nil {
		current = j.New("id", run.Get("id"), "assistantMessageId", run.Get("assistantMessageId"), "phase", run.Get("phase"))
	}
	return j.New("messages", messages, "historyRevision", revision.Get("value"), "run", current, "pendingSteerIds", pending), nil
}

func (h *Handler) chatQueueHTTP(r *http.Request, user string) (int, any, error) {
	if r.Method != "GET" && r.Method != "POST" || r.URL.Path == "/api/chat/steer" && r.Method != "POST" {
		return notFound()
	}
	// Keep the admission lock only around acceptance. Already accepted chat work
	// retains the native dispatcher while a full shutdown waits for it to settle.
	if r.Method == "POST" && r.URL.Path == "/api/chat/queue" {
		h.executionAdmission.RLock()
		defer h.executionAdmission.RUnlock()
		if h.executionDraining.Load() {
			return 0, nil, failure{503, "Chat admission is paused while accepted work drains"}
		}
	}
	fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "now", float64(conversationTime(r.Context()).UnixMilli()))
	var q *j.Object
	session := r.URL.Query().Get("sessionId")
	if r.Method == "POST" {
		var err error
		q, err = body(r)
		if err != nil {
			return 0, nil, err
		}
		session = stringValue(q.Get("sessionId"))
	}
	if r.Method == "GET" || q.Has("sessionId") && q.Get("sessionId") != nil || r.URL.Path == "/api/chat/steer" {
		if session == "" && r.URL.Path == "/api/chat/steer" {
			return 0, nil, failure{400, "sessionId is required"}
		}
		fields.Set("sessionId", session)
		record, err := h.conversationRead(fields, "session")
		if err != nil {
			return 0, nil, err
		}
		if record == nil {
			return 0, nil, failure{404, "Session not found"}
		}
		if err := h.conversationUnlocked(fields, objectValue(record)); err != nil {
			return 0, nil, err
		}
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /api/chat/queue":
		state, err := h.queuedChatState(r.Context(), user, fields)
		return 200, state, err
	case "POST /api/chat/queue":
		if q.Has("retryId") {
			if session == "" {
				return 0, nil, failure{400, "sessionId is required for retry"}
			}
			id, valid := q.Get("retryId").(float64)
			if !valid || !j.SafeInteger(id) {
				return 0, nil, failure{404, "Failed queued message not found"}
			}
			retried, err := h.jobCall(user, "queueRetry", j.New("id", id, "sessionId", session, "recovering", true))
			if err != nil {
				return 0, nil, err
			}
			if retried != true {
				return 0, nil, failure{404, "Failed queued message not found"}
			}
			h.startChatQueue(nil)
			return 202, j.New("ok", true), nil
		}
		if !chatRequestID.MatchString(stringValue(q.Get("requestId"))) {
			return 0, nil, failure{400, "requestId is required"}
		}
		content := conversations.NormalizeContent(q.Get("content"))
		if !hasQueuedContent(content, true) {
			return 0, nil, failure{400, "content must not be empty"}
		}
		if q.Has("temperature") {
			v, ok := q.Get("temperature").(float64)
			if !ok || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 2 {
				return 0, nil, failure{400, "temperature must be between 0 and 2"}
			}
		}
		for _, key := range []string{"agentId", "skillId"} {
			if v := q.Get(key); v != nil {
				text, ok := v.(string)
				if !ok || len(j.CodeUnits(text)) > 200 {
					return 0, nil, failure{400, key + " must be a string"}
				}
			}
		}
		options := j.New()
		for _, key := range []string{"temperature", "agentId", "skillId"} {
			if q.Has(key) {
				options.Set(key, q.Get(key))
			}
		}
		fields.Merge(j.New("command", "accept", "requestId", q.Get("requestId"), "content", string(j.Encode(content)), "options", string(j.Encode(options))))
		row, err := h.conversationState("queue", fields)
		if err != nil {
			return 0, nil, queueHTTPFailure(err)
		}
		// Admission is canonical before any browser response. Its request ID makes
		// a lost HTTP response safe to retry without accepting a second message.
		if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
			return 0, nil, err
		}
		h.startChatQueue(nil)
		run, err := h.conversationRun(r.Context(), user, stringValue(objectValue(row).Get("session_id")))
		if err != nil {
			return 0, nil, err
		}
		message, err := queuedMessageView(objectValue(row), run)
		if err != nil {
			return 0, nil, err
		}
		return 202, j.New("message", message), nil
	case "POST /api/chat/steer":
		content := conversations.NormalizeContent(q.Get("content"))
		if !hasQueuedContent(content, false) {
			return 0, nil, failure{400, "content must not be empty"}
		}
		if q.Has("requestId") && !chatRequestID.MatchString(stringValue(q.Get("requestId"))) {
			return 0, nil, failure{400, "Invalid requestId"}
		}
		run, err := h.conversationRun(r.Context(), user, session)
		if err != nil {
			return 0, nil, err
		}
		id := any("")
		if run.Get("status") == "running" && run.Get("acceptingSteers") == true {
			id = run.Get("id")
		}
		request := j.New("command", "steer", "id", id, "sessionId", session, "content", content, "directory", fields.Get("directory"))
		if q.Has("requestId") {
			request.Merge(j.New("requestId", q.Get("requestId"), "options", "{}"))
		}
		reply := h.liveRunCall(context.WithoutCancel(r.Context()), j.New("user", user, "request", request))
		if reply.Has("error") {
			return 0, nil, queueHTTPFailure(nativeError(stringValue(reply.Get("error")), int(contextNumber(reply.Get("status")))))
		}
		result := objectValue(reply.Get("result"))
		if q.Has("requestId") {
			message := objectValue(result.Get("receipt")).Get("message_id")
			if message == nil {
				return 0, nil, failure{404, "No active chat run to steer"}
			}
			state, err := h.queuedChatState(r.Context(), user, fields)
			if err != nil {
				return 0, nil, err
			}
			return 202, j.New("messageId", message, "queued", slices.Contains(values(state.Get("pendingSteerIds")), message)), nil
		}
		if result == nil || len(result.Keys()) == 0 {
			return 0, nil, failure{404, "No active chat run to steer"}
		}
		return 202, result, nil
	}
	return notFound()
}

func hasQueuedContent(content *j.Object, external bool) bool {
	if j.Trim(conversations.DisplayText(content)) != "" {
		return true
	}
	for _, raw := range values(content.Get("parts")) {
		kind := objectValue(raw).Get("type")
		if kind == "image" || external && kind == "external_context" {
			return true
		}
	}
	return false
}
