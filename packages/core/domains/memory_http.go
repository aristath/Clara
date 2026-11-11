package domains

import (
	"context"
	"errors"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func memoryPath(path string) bool { return strings.HasPrefix(path, "/api/memory/") }

func sessionContextPath(path string) bool {
	parts := strings.Split(strings.TrimPrefix(path, "/api/sessions/"), "/")
	return strings.HasPrefix(path, "/api/sessions/") && len(parts) == 2 && parts[0] != "" && parts[1] == "context"
}

func memoryOwners(user string) []any {
	if user == "clara" {
		return []any{user}
	}
	return []any{user, "clara"}
}

// HTTP uses the existing public continuation driver. Observer loss cannot own
// an accepted MCP write or cause a second submission during local recovery.
func (h *Handler) callMemoryWrite(ctx context.Context, user string, args *j.Object, key string) (any, error) {
	h.executionAdmission.RLock()
	if h.executionDraining.Load() {
		h.executionAdmission.RUnlock()
		return nil, failure{503, "Memory write admission is paused while accepted work drains"}
	}
	input := j.New("domain", "memory-write", "user", user, "callId", "memory-write:"+uuid(), "args", args, "callKey", key, "public", true)
	ctx = WithConsumer(context.WithoutCancel(ctx), storage.WriterIdentity(os.Getpid()))
	err := h.rememberPublicWrite(ctx, user, input)
	h.executionAdmission.RUnlock()
	if err != nil {
		return nil, err
	}
	for {
		reply := h.privateRequest(ctx, input)
		if next := objectValue(reply.Get("next")); next != nil {
			input = next
			if err := executionPause(h.done, 250*time.Millisecond, nil); err != nil {
				return nil, err
			}
			continue
		}
		if reply.Has("error") {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		return reply.Get("result"), nil
	}
}

func (h *Handler) memoryHTTP(r *http.Request, user string) (int, any, error) {
	path := r.URL.Path
	id, item := mediaItemID(path, "/api/memory/memories/")
	dispatch := path
	if item {
		dispatch = "/api/memory/memories/[id]"
	}
	switch r.Method + " " + dispatch {
	case "GET /api/memory/configuration", "GET /api/memory/stats", "GET /api/memory/memories", "POST /api/memory/memories", "GET /api/memory/memories/[id]", "PATCH /api/memory/memories/[id]", "POST /api/memory/recall-preview":
	default:
		return notFound()
	}
	if path == "/api/memory/recall-preview" {
		return h.chatRecallPreview(r, user)
	}
	if (path == "/api/memory/memories" && r.Method == "POST") || (item && r.Method == "PATCH") {
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		status := 201
		if item {
			input.Set("id", id)
			status = 200
		}
		value, err := h.callMemoryWrite(r.Context(), user, input, r.Header.Get("Idempotency-Key"))
		return status, value, err
	}
	settings, err := h.memorySettings(r.Context(), user)
	if err != nil {
		return 0, nil, err
	}
	location, err := songyaLocation(settings)
	if err != nil {
		return 0, nil, err
	}
	query := func(command string, fields *j.Object) (*j.Object, error) {
		return h.songyaQuery(r.Context(), location, command, fields)
	}
	owners := memoryOwners(user)
	switch path {
	case "/api/memory/configuration":
		value, err := query("configuration", nil)
		config := location.Get("config")
		if config == nil {
			config = filepath.Join(stringValue(location.Get("store")), "config.json")
		}
		return 200, j.New("engine", "songya", "store", location.Get("store"), "config", config).Merge(value).Merge(j.New("owners", owners)), err
	case "/api/memory/stats":
		value, err := query("stats", j.New("owners", owners))
		if err != nil {
			return 0, nil, err
		}
		counts := objectValue(value.Get("counts"))
		count := func(name string) any {
			if value := counts.Get(name); value != nil {
				return value
			}
			return 0
		}
		result := j.New("engine", "songya", "totalMemories", count("memories"), "entities", count("entities"), "stories", count("stories"), "topics", count("topics"))
		if value.Has("diagnostics") {
			result.Set("diagnostics", value.Get("diagnostics"))
		}
		return 200, result, nil
	case "/api/memory/memories":
		params := r.URL.Query()
		if owner := params.Get("user"); owner != "" {
			owners = []any{owner}
		}
		limit, err := boundedQueryInteger(params, "limit", 25, 1, 100)
		if err != nil {
			return 0, nil, err
		}
		offset, err := boundedQueryInteger(params, "offset", 0, 0, 9007199254740991)
		if err != nil {
			return 0, nil, err
		}
		kind := "memories"
		if params.Has("kind") {
			kind = params.Get("kind")
		}
		fields := j.New("owners", owners, "kind", kind, "limit", limit, "offset", offset)
		if params.Has("q") {
			fields.Set("text", params.Get("q"))
		}
		value, err := query("list", fields)
		return 200, value, err
	default:
		fields := j.New("id", id)
		if source := r.URL.Query().Get("source"); source != "" {
			fields = j.New("source", source)
		}
		value, err := query("read", fields)
		if err != nil {
			return 0, nil, err
		}
		if value.Get("record") == nil {
			if len(values(value.Get("diagnostics"))) > 0 {
				return 0, nil, failure{503, "Songya catalogue is incomplete; retry reading this record"}
			}
			return 0, nil, failure{404, "Memory not found"}
		}
		return 200, value.Get("record"), nil
	}
}

// Both saved and previewed prompts require the owning, unlocked public session.
func (h *Handler) sessionContextHTTP(r *http.Request, user string) (int, any, error) {
	switch r.Method + " /api/sessions/[id]/context" {
	case "GET /api/sessions/[id]/context", "POST /api/sessions/[id]/context":
	default:
		return notFound()
	}
	encoded := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/sessions/"), "/context")
	id, err := url.PathUnescape(encoded)
	if err != nil {
		return 0, nil, failure{400, "Invalid session ID"}
	}
	fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", id)
	row, err := h.conversationRead(fields, "session")
	if err != nil {
		return 0, nil, err
	}
	if row == nil {
		return 0, nil, failure{404, "Session not found"}
	}
	if err := h.conversationUnlocked(fields, objectValue(row)); err != nil {
		return 0, nil, err
	}
	params := r.URL.Query()
	source := "sent"
	if params.Has("source") {
		source = params.Get("source")
	}
	count := params.Get("count")
	if r.Method == "GET" && source != "sent" && source != "preview" {
		return 0, nil, failure{400, "Context source must be sent or preview"}
	}
	if r.Method == "GET" && count != "" && source != "preview" {
		return 0, nil, failure{400, "Token counting requires a current preview"}
	}
	if r.Method == "GET" && source == "sent" {
		if params.Has("temperature") {
			if _, err := contextTemperature(params.Get("temperature")); err != nil {
				return 0, nil, err
			}
		}
		value, err := h.sentContext(r.Context(), fields.Copy().Merge(j.New("command", "read")))
		return 200, j.New("snapshot", value), err
	}
	command := "recall"
	input := j.New("domain", "chat-background", "user", user, "callId", "context-http:"+uuid(), "sessionId", id, "directory", fields.Get("directory"), "public", true)
	if r.Method == "GET" {
		command = "preview-context"
		body := j.New("sessionId", id, "messages", []any{}, "countTokens", count != "")
		if agent := objectValue(row).Get("agent_id"); agent != nil {
			body.Set("agentId", agent)
		}
		if params.Has("temperature") {
			temperature, err := contextTemperature(params.Get("temperature"))
			if err != nil {
				return 0, nil, err
			}
			body.Set("temperature", temperature)
		}
		input.Set("body", body)
	}
	input.Set("command", command)
	// Accepted preparation owns its lease until cleanup, even if the browser
	// disconnects while a transient observation is being repaired.
	ctx := WithConsumer(context.WithoutCancel(r.Context()), storage.WriterIdentity(os.Getpid()))
	for {
		reply := h.privateRequest(ctx, input)
		if next := objectValue(reply.Get("next")); next != nil {
			input = next
			if err := executionPause(h.done, 250*time.Millisecond, nil); err != nil {
				return 0, nil, err
			}
			continue
		}
		if reply.Has("error") {
			message := stringValue(reply.Get("error"))
			if strings.HasPrefix(message, "Invalid context template") || strings.HasPrefix(message, "Cannot read ") && strings.Contains(message, "context template") {
				return 0, nil, failure{503, message}
			}
			return 0, nil, errors.New(message)
		}
		if r.Method == "POST" {
			return 200, j.New("ok", true), nil
		}
		if count == "only" {
			return 200, j.New("count", objectValue(reply.Get("result")).Get("tokenCount")), nil
		}
		return 200, j.New("snapshot", reply.Get("result")), nil
	}
}

func contextTemperature(raw string) (any, error) {
	n, ok := j.Number(raw).(float64)
	if !ok {
		n, ok = j.IntegerString(raw).(float64)
	}
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > 2 {
		return nil, failure{400, "Invalid temperature"}
	}
	return n, nil
}
