package domains

import (
	"bytes"
	"context"
	"errors"
	"math"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	playbooks "github.com/aristath/go-playbook-runtime"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func playbookRunPath(path string) (string, bool) {
	value, found := strings.CutPrefix(path, "/api/playbooks/")
	parts := strings.Split(value, "/")
	if !found || len(parts) != 2 || parts[0] == "" || parts[1] != "run" {
		return "", false
	}
	id, err := url.PathUnescape(parts[0])
	return id, err == nil
}

func playbookApplicationPath(path string) bool {
	_, found := playbookRunPath(path)
	return found || path == "/api/playbook-queue"
}

// Native HTTP callers use the same trusted-consumer continuation as remaining
// internal clients. Disconnecting a browser never discards an accepted save.
func (h *Handler) callPlaybookApplication(ctx context.Context, user, command string, request *j.Object) (*j.Object, error) {
	input := j.New("domain", "playbook-application", "command", command, "callId", uuid(), "user", user, "public", true, "request", request)
	ctx = WithConsumer(context.WithoutCancel(ctx), storage.WriterIdentity(os.Getpid()))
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
			status := int(contextNumber(reply.Get("status")))
			if status == 0 {
				return nil, errors.New(j.String(reply.Get("error")))
			}
			return nil, failure{status, j.String(reply.Get("error"))}
		}
		return objectValue(reply.Get("result")), nil
	}
}

func (h *Handler) playbookHTTP(w http.ResponseWriter, r *http.Request, user string) (int, any, error, bool) {
	admitting := r.Method == "POST"
	defer func() {
		if admitting {
			h.executionAdmission.RUnlock()
		}
	}()
	if r.Method == "POST" {
		// A batch is one admission boundary: draining must not split it after
		// some of its canonical items have already been accepted.
		h.executionAdmission.RLock()
		if h.executionDraining.Load() {
			return 0, nil, failure{503, "Playbook admission is paused while accepted work drains"}, false
		}
	}
	if r.Method+" "+r.URL.Path == "POST /api/playbook-queue" {
		value, err := readBody(r)
		if err != nil {
			return 0, nil, err, false
		}
		requests, err := normalizePlaybookQueueRequests(value)
		if err != nil {
			return 0, nil, err, false
		}
		items := []any{}
		for _, request := range requests {
			item, err := h.callPlaybookApplication(r.Context(), user, "enqueue", request)
			if err != nil {
				return 0, nil, err, false
			}
			public := j.New()
			for _, field := range []string{"id", "scheduleId", "playbookId", "runAsUserId", "title", "inputs", "dedupeKey", "priority", "reasoningEffort", "status"} {
				public.Set(field, item.Get(field))
			}
			items = append(items, public)
		}
		if len(items) == 1 {
			return 201, j.New("ok", true, "item", items[0]), nil, false
		}
		return 201, j.New("ok", true, "items", items), nil, false
	}
	if r.URL.Path == "/api/playbook-queue" {
		return 404, nil, failure{404, "Not found"}, false
	}
	book, _ := playbookRunPath(r.URL.Path)
	var id string
	switch r.Method + " /api/playbooks/[id]/run" {
	case "POST /api/playbooks/[id]/run":
		data, err := readRequestBytes(r)
		if err != nil {
			return 0, nil, err, false
		}
		var body any
		if len(bytes.TrimSpace(data)) != 0 {
			body, err = j.Decode(bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf}))
			if err != nil {
				return 0, nil, failure{400, "Invalid JSON"}, false
			}
		}
		result, err := h.callPlaybookApplication(r.Context(), user, "start", j.New("playbookId", book, "triggeringUserId", user, "body", body))
		if err != nil {
			return 0, nil, err, false
		}
		id = stringValue(result.Get("playbookRunId"))
		h.executionAdmission.RUnlock()
		admitting = false // Streaming owns no admission lock.
		if r.Header.Get("X-Clara-Run-Receipt") == "1" {
			return 200, result, nil, false
		}
		w.Header().Set("X-Playbook-Run-Id", id)
	case "GET /api/playbooks/[id]/run", "DELETE /api/playbooks/[id]/run":
		expected := j.Trim(r.URL.Query().Get("runId"))
		if r.Method == "DELETE" && expected != "" {
			id = expected
		} else {
			var err error
			id, err = h.activePlaybookRunID(r.Context(), user, book)
			if err != nil {
				return 0, nil, err, false
			}
		}
		var record *j.Object
		if id != "" {
			value, err := h.runtimeRead(r.Context(), user, "getPlaybookRun", id)
			if err != nil {
				return 0, nil, err, false
			}
			record = objectValue(value)
		}
		visible := record.Get("playbookId") == book && playbookVisible(record, user)
		if r.Method == "DELETE" {
			if expected != "" && record.Get("playbookId") != book || record != nil && !visible {
				return 404, nil, nil, false
			}
			result, err := h.callPlaybookApplication(r.Context(), user, "cancel", j.New("playbookId", book, "runId", id, "visible", true))
			if err != nil {
				return 0, nil, err, false
			}
			if result.Get("cancelled") == true {
				return 204, nil, nil, false
			}
			return 404, nil, nil, false
		}
		if !visible {
			id = ""
		}
		if r.Header.Get("X-Clara-Run-Receipt") == "1" {
			var value any
			if id != "" {
				value = id
			}
			return 200, j.New("playbookRunId", value), nil, false
		}
	default:
		return 404, nil, failure{404, "Not found"}, false
	}
	if id == "" {
		return 204, nil, nil, false
	}
	if err := h.rememberObservations(r.Context()); err != nil {
		return 0, nil, err, false
	}
	if err := h.manualPlaybookSSE(w, r, user, book, id); err != nil {
		return 0, nil, err, false
	}
	return 0, nil, nil, true
}

func normalizePlaybookQueueRequests(value any) ([]*j.Object, error) {
	items, ok := value.([]any)
	if !ok {
		items, ok = objectValue(value).Get("items").([]any)
	}
	if !ok {
		items = []any{value}
	}
	if len(items) == 0 {
		return nil, failure{400, "At least one playbook enqueue request is required"}
	}
	if len(items) > 500 {
		return nil, failure{400, "At most 500 playbook enqueue requests are allowed"}
	}
	requests := []*j.Object{}
	optional := func(value any) any {
		text, ok := value.(string)
		if ok && j.Trim(text) != "" {
			return j.Trim(text)
		}
		return nil
	}
	for _, value := range items {
		raw := objectValue(value)
		if raw == nil {
			return nil, failure{400, "Playbook enqueue request must be an object"}
		}
		if raw.Has("eligibleAt") || raw.Has("eligible_at") {
			return nil, failure{400, "Delayed playbook scheduling is no longer supported"}
		}
		book := j.Trim(stringValue(raw.Get("playbook")))
		if book == "" {
			return nil, failure{400, "playbook is required"}
		}
		inputs, err := playbooks.NormalizeInputs(raw.Get("inputs"), "inputs")
		if err != nil {
			return nil, failure{400, err.Error()}
		}
		var priority any
		if value := raw.Get("priority"); value != nil && value != "" {
			valid := false
			switch value.(type) {
			case float64, string:
				valid = true
			}
			number, ok := j.Number(value).(float64)
			if !valid || !ok || math.IsNaN(number) || math.IsInf(number, 0) {
				return nil, failure{400, "priority must be a finite number"}
			}
			priority = math.Floor(number)
		}
		dedupe := raw.Get("dedupeKey")
		if dedupe == nil {
			dedupe = raw.Get("dedupe_key")
		}
		requests = append(requests, j.New("playbook", book, "inputs", inputs, "title", optional(raw.Get("title")), "dedupeKey", optional(dedupe),
			"priority", priority, "reasoningEffort", optional(raw.Get("reasoning_effort"))))
	}
	return requests, nil
}

func (h *Handler) manualPlaybookSSE(w http.ResponseWriter, r *http.Request, user, book, id string) error {
	value, err := h.contextProvider(r.Context(), user, "playbook-stream", j.New("id", id))
	if err != nil {
		return err
	}
	observation := objectValue(value)
	host := stringValue(observation.Get("host"))
	reply := h.playbookStreamCall(j.New("host", host, "id", id, "command", "get", "stream", observation.Get("stream")))
	if reply.Has("error") {
		return errors.New(j.String(reply.Get("error")))
	}
	state, wake := h.watchPlaybookStream(host, id)
	if state == nil {
		w.WriteHeader(204)
		return nil
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	controller := http.NewResponseController(w)
	write := func(line string) bool {
		if _, err := w.Write([]byte(line)); err != nil {
			return false
		}
		return controller.Flush() == nil
	}
	if dropped := contextNumber(state.Get("dropped")); dropped > 0 {
		if !write(streamLine(j.New("type", "live-stream:truncated", "dropped", dropped))) {
			return nil
		}
	}
	cursor := j.New("after", contextNumber(state.Get("dropped"))-1, "nodeTokens", j.New())
	generation := state.Get("generation")
	for {
		if state == nil || state.Get("generation") != generation {
			return nil
		}
		next := nextPlaybookStream(state, cursor)
		cursor = objectValue(next.Get("cursor"))
		if frame := objectValue(next.Get("frame")); frame != nil {
			if frame.Get("type") != "line" {
				write(streamLine(j.New("type", "error", "error", frame.Get("error"))))
				return nil
			}
			line := stringValue(frame.Get("data"))
			if !write(line) {
				return nil
			}
			if decoded, err := j.Decode([]byte(strings.TrimSpace(strings.TrimPrefix(line, "data: ")))); err == nil && playbookStreamTerminal(objectValue(decoded)) {
				return nil
			}
		} else if next.Get("done") == true {
			return nil
		} else {
			select {
			case <-r.Context().Done():
				return nil
			case <-h.done.Done():
				return nil
			case <-wake:
			}
		}
		state, wake = h.watchPlaybookStream(host, id)
	}
}
