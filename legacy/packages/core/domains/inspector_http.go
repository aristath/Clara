package domains

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

type browserUserKey struct{}

// Inspector permission follows the authenticated cookie, independently of an
// effective service profile. Only the trusted application boundary supplies it.
func WithBrowserUser(ctx context.Context, user string) context.Context {
	return context.WithValue(ctx, browserUserKey{}, user)
}

func inspectorPath(path string) bool { return strings.HasPrefix(path, "/api/subconscious/") }

func (h *Handler) inspectorHTTP(r *http.Request) (int, any, error) {
	user, _ := r.Context().Value(browserUserKey{}).(string)
	if user == "" {
		return 0, nil, failure{401, "Login required"}
	}
	if user != h.defaultUser {
		return 0, nil, failure{403, "Subconscious inspection is available only to the primary account"}
	}
	if r.URL.Path == "/api/subconscious/control" {
		if r.Method+" "+r.URL.Path != "GET /api/subconscious/control" && r.Method+" "+r.URL.Path != "POST /api/subconscious/control" {
			return notFound()
		}
		if r.Method == "POST" {
			q, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			enabled, ok := q.Get("enabled").(bool)
			if !ok {
				return 0, nil, failure{400, "enabled must be a boolean"}
			}
			reply, err := h.runLocalWrite(r.Context(), j.New("domain", "settings", "op", "set-subconscious", "value", enabled, "user", user), false)
			if err != nil {
				return 0, nil, err
			}
			if reply.Has("error") {
				return 0, nil, failure{500, stringValue(reply.Get("error"))}
			}
			if enabled {
				h.startChatQueue(nil)
			}
		}
		reply := h.setting(user, "load-device", nil)
		if reply.Has("error") {
			return 0, nil, failure{500, "Internal Server Error"}
		}
		return 200, j.New("enabled", objectValue(reply.Get("result")).Get("subconsciousEnabled") != false), nil
	}
	if r.Method != "GET" {
		return notFound()
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/subconscious/sessions"), "/")
	command, id, key := "sessions", "", ""
	if len(parts) > 1 && parts[0] == "" && parts[1] != "" {
		command, id = "detail", parts[1]
		if len(parts) == 3 && parts[2] == "context" {
			command = "admit"
		} else if len(parts) == 4 && (parts[2] == "jobs" || parts[2] == "results") && parts[3] != "" {
			key = parts[3]
			command = "job"
			if parts[2] == "results" {
				command = "result"
			}
		} else if len(parts) != 2 {
			return notFound()
		}
	} else if r.URL.Path != "/api/subconscious/sessions" {
		return notFound()
	}
	endpoint := "/api/subconscious/sessions"
	switch command {
	case "detail":
		endpoint = "/api/subconscious/sessions/[id]"
	case "admit":
		endpoint = "/api/subconscious/sessions/[id]/context"
	case "job":
		endpoint = "/api/subconscious/sessions/[id]/jobs/[jobId]"
	case "result":
		endpoint = "/api/subconscious/sessions/[id]/results/[resultId]"
	}
	switch r.Method + " " + endpoint {
	case "GET /api/subconscious/sessions", "GET /api/subconscious/sessions/[id]", "GET /api/subconscious/sessions/[id]/context", "GET /api/subconscious/sessions/[id]/jobs/[jobId]", "GET /api/subconscious/sessions/[id]/results/[resultId]":
	default:
		return notFound()
	}
	if command == "admit" && r.URL.Query().Has("source") && r.URL.Query().Get("source") != "sent" {
		return 0, nil, failure{400, "Only saved requests are available in the read-only inspector"}
	}
	fields := j.New("command", command, "id", id, "key", key, "directory", filepath.Join(h.root, "users", "clara", "chats"), "sourceDirectory", filepath.Join(h.root, "users", h.defaultUser, "chats"), "scheduleDirectory", filepath.Join(h.root, "users", "clara"), "primaryUserId", h.defaultUser)
	var value any
	var err error
	if command == "sessions" || command == "detail" {
		var snapshot any
		if command == "detail" {
			snapshot, err = h.contextSnapshot(r.Context(), j.New("command", "read", "directory", fields.Get("directory"), "sessionId", id))
		}
		if err == nil {
			provider, problem := h.callback(r.Context(), "jobProvider", user, j.New("command", "list"))
			err = problem
			if err == nil {
				reply := h.liveInspection(user, j.New("query", fields, "snapshot", snapshot, "executionHost", objectValue(provider).Get("host")))
				if reply.Has("error") {
					return 0, nil, failure{503, stringValue(reply.Get("error"))}
				}
				value = reply.Get("result")
			}
		}
	} else {
		value, err = h.conversationState("inspect", fields)
	}
	if err != nil {
		return 0, nil, err
	}
	if reply := objectValue(value); reply != nil && reply.Has("error") {
		return 0, nil, failure{int(contextNumber(reply.Get("status"))), stringValue(reply.Get("error"))}
	}
	if command == "admit" {
		snapshot, err := h.contextSnapshot(r.Context(), j.New("command", "read", "directory", fields.Get("directory"), "sessionId", id))
		return 200, j.New("snapshot", snapshot), err
	}
	return 200, value, nil
}
