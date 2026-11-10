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

	calendar "github.com/aristath/go-calendar"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func automationPath(path string) bool {
	return path == "/api/automations" || strings.HasPrefix(path, "/api/automations/")
}

func automationHTTPError(err error) error {
	if err == nil {
		return nil
	}
	var httpFailure failure
	if errors.As(err, &httpFailure) {
		return err
	}
	status := 400
	switch err.Error() {
	case "automation_not_found", "automation_run_not_found":
		status = 404
	case "automation_revision_conflict", "automation_archived", "automation_run_not_approvable", "automation_run_not_deniable", "automation_run_not_cancellable", "automation_run_already_completed":
		status = 409
	}
	return failure{status, err.Error()}
}

// HTTP and tools share the retained mutation frame and canonical native owner.
// A disconnected browser does not cancel an accepted save or allocate it again.
func (h *Handler) automationHTTPMutation(ctx context.Context, user, op string, args *j.Object) (any, error) {
	ctx = WithConsumer(context.WithoutCancel(ctx), storage.WriterIdentity(os.Getpid()))
	input := j.New("domain", "automation-tool", "op", op, "args", args, "rawResult", true, "callId", uuid(), "user", user, "public", true)
	for {
		reply := h.privateRequest(ctx, input)
		if next := objectValue(reply.Get("next")); next != nil {
			input = next
			if err := executionPause(h.done, time.Duration(math.Max(1, contextNumber(reply.Get("delay"))))*time.Millisecond, nil); err != nil {
				return nil, err
			}
			continue
		}
		if reply.Has("error") {
			return nil, errors.New(j.String(reply.Get("error")))
		}
		return reply.Get("result"), nil
	}
}

func (h *Handler) automationHTTP(r *http.Request, user string) (status int, result any, problem error) {
	defer func() { problem = automationHTTPError(problem) }()
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/automations"), "/")
	for i := range parts {
		if decoded, err := url.PathUnescape(parts[i]); err == nil {
			parts[i] = decoded
		}
	}
	dispatch := "/api/automations"
	switch {
	case len(parts) == 1 && parts[0] == "":
	case len(parts) == 2 && parts[1] == "runs":
		dispatch += "/runs"
	case len(parts) == 2 && parts[1] != "":
		dispatch += "/[id]"
	case len(parts) == 3 && parts[1] != "":
		dispatch += "/[id]/" + parts[2]
	case len(parts) == 4 && parts[1] == "runs" && parts[2] != "":
		dispatch += "/runs/[id]/" + parts[3]
	default:
		return notFound()
	}
	switch r.Method + " " + dispatch {
	case "GET /api/automations", "POST /api/automations", "GET /api/automations/[id]", "PATCH /api/automations/[id]", "DELETE /api/automations/[id]", "POST /api/automations/[id]/restore", "GET /api/automations/[id]/runs", "GET /api/automations/runs", "POST /api/automations/runs/[id]/approve", "POST /api/automations/runs/[id]/deny", "POST /api/automations/runs/[id]/cancel":
	default:
		return notFound()
	}
	// The predecessor parses mutation bodies before resolving storage. Invalid
	// input must not initialize a writer or wait on an unavailable profile.
	var input *j.Object
	if r.Method == "POST" || r.Method == "PATCH" {
		var err error
		input, err = body(r)
		if err != nil {
			return 0, nil, err
		}
	}
	scope, err := h.automationScope(user)
	if err != nil {
		return 0, nil, err
	}
	query := func(op string, args *j.Object) (any, error) {
		return h.automationApplicationValue(user, j.New("op", op, "args", args, "scope", scope))
	}
	mutate := func(op string, args *j.Object, code int) (int, any, error) {
		value, err := h.automationHTTPMutation(r.Context(), user, op, args)
		return code, value, err
	}
	if len(parts) == 1 && parts[0] == "" {
		switch r.Method {
		case "GET":
			archived := "active"
			if r.URL.Query().Has("archived") {
				archived = r.URL.Query().Get("archived")
			}
			if archived != "active" && archived != "archived" && archived != "all" {
				return 0, nil, errors.New("archived must be active, archived, or all")
			}
			args := j.New("archived", archived)
			if r.URL.Query().Has("q") {
				args.Set("query", r.URL.Query().Get("q"))
			}
			rows, err := query("query", args)
			if err != nil {
				return 0, nil, err
			}
			for _, value := range values(rows) {
				rule := objectValue(value)
				trigger := objectValue(rule.Get("trigger"))
				if trigger.Get("kind") == "time" {
					normalized, err := h.dateQuery(r.Context(), j.New("operation", "normalizeDate", "at", trigger.Get("at"), "rule", trigger.Get("recurrence"), "requireComplete", true))
					if err != nil {
						return 0, nil, err
					}
					rule.Set("trigger", j.New("kind", "time").Merge(objectValue(normalized)))
				}
			}
			config, err := calendar.LoadConfig(filepath.Join(h.appRoot, "data/calendar.json"))
			return 200, j.New("automations", rows, "timeZone", config.TimeZone), err
		case "POST":
			return mutate("add", input, 201)
		}
	}
	limit := func(fallback float64, message string) (float64, error) {
		value := any(fallback)
		if r.URL.Query().Has("limit") {
			value = j.Number(r.URL.Query().Get("limit"))
		}
		n, ok := value.(float64)
		if !ok || !j.SafeInteger(n) || n < 1 || n > 500 {
			return 0, errors.New(message)
		}
		return n, nil
	}
	if len(parts) == 2 && parts[1] == "runs" && r.Method == "GET" {
		n, err := limit(100, "limit must be a positive integer")
		if raw := j.Number(r.URL.Query().Get("limit")); r.URL.Query().Has("limit") && j.SafeInteger(raw) && contextNumber(raw) > 500 {
			err = errors.New("limit must be from 1 through 500")
		}
		if err != nil {
			return 0, nil, err
		}
		rows, err := query("open-runs", j.New("limit", n))
		return 200, j.New("runs", rows), err
	}
	if len(parts) == 2 && parts[1] != "" {
		args := j.New("id", parts[1])
		switch r.Method {
		case "GET":
			value, err := query("get", args)
			return 200, value, err
		case "PATCH":
			if input.Has("id") {
				return 0, nil, errors.New("id must not be included in the request body")
			}
			return mutate("change", input.Merge(args), 200)
		case "DELETE":
			revision := j.Number(r.URL.Query().Get("expected_revision"))
			if !j.SafeInteger(revision) || contextNumber(revision) < 1 {
				return 0, nil, errors.New("expected_revision must be a positive integer")
			}
			return mutate("archive", args.Merge(j.New("expected_revision", revision)), 200)
		}
	}
	if len(parts) == 3 && parts[1] != "" {
		args := j.New("id", parts[1])
		if parts[2] == "runs" && r.Method == "GET" {
			n, err := limit(50, "limit must be from 1 through 500")
			if err != nil {
				return 0, nil, err
			}
			if _, err := query("get", args); err != nil {
				return 0, nil, err
			}
			args.Set("limit", n)
			if r.URL.Query().Has("after_id") {
				args.Set("after_id", r.URL.Query().Get("after_id"))
			}
			rows, err := query("history", args)
			return 200, j.New("runs", rows), err
		}
		if parts[2] == "restore" && r.Method == "POST" {
			if input.Has("id") || input.Has("restore") {
				return 0, nil, errors.New("id and restore must not be included in the request body")
			}
			return mutate("archive", j.New("id", parts[1], "expected_revision", input.Get("expected_revision"), "restore", true), 200)
		}
	}
	if len(parts) == 4 && parts[1] == "runs" && parts[2] != "" && r.Method == "POST" && containsString([]string{"approve", "deny", "cancel"}, parts[3]) {
		if len(input.Keys()) != 0 {
			name := map[string]string{"approve": "approval", "deny": "denial", "cancel": "cancellation"}[parts[3]]
			return 0, nil, errors.New(name + " body must be empty")
		}
		op := map[string]string{"approve": "executionApprove", "deny": "executionDeny", "cancel": "executionCancel"}[parts[3]]
		value, err := h.automationNative(scope.Copy().Merge(j.New("op", op, "id", parts[2], "actor", "user:"+user+":web")))
		return 200, publicAutomationRun(objectValue(value)), err
	}
	return notFound()
}
