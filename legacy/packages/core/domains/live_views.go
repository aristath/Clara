package domains

import (
	"context"
	"net/http"
	"slices"
	"sort"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func playbookVisible(run *j.Object, user string) bool {
	return run.Get("runAsUserId") == "clara" || run.Get("runAsUserId") == user || run.Get("triggeringUserId") == user
}

func playbookRunView(run *j.Object) *j.Object {
	status := "running"
	switch run.Get("status") {
	case "succeeded":
		status = "done"
	case "failed":
		status = "error"
	case "cancelled":
		status = "cancelled"
	case "interrupted":
		status = "interrupted"
	}
	title := run.Get("title")
	if title == nil {
		title = run.Get("playbookId")
	}
	var summary any
	if step := stringValue(run.Get("currentStepId")); step != "" {
		summary = "Current step: " + step
	}
	view := j.New("id", run.Get("id"), "kind", "playbook", "title", title, "refId", run.Get("playbookId"), "status", status, "summary", summary)
	for _, key := range []string{"error", "createdAt", "updatedAt"} {
		if run.Has(key) {
			view.Set(key, run.Get(key))
		}
	}
	return view
}

func (h *Handler) runViewRequest(ctx context.Context, r *http.Request, user string) (any, error) {
	list := r.URL.Path == "/api/runs"
	defaultLimit, maximum := 500, 1000
	if list {
		defaultLimit, maximum = 50, 200
	}
	limit, err := boundedQueryInteger(r.URL.Query(), "limit", defaultLimit, 1, maximum)
	if err != nil {
		return nil, err
	}
	if list {
		facts, err := h.callback(ctx, "liveFacts", user, j.New("command", "playbook-runs", "limit", limit))
		if err != nil {
			return nil, err
		}
		runs := []any{}
		for _, value := range values(facts) {
			if run := objectValue(value); playbookVisible(run, user) {
				runs = append(runs, playbookRunView(run))
			}
		}
		reply := h.liveViewRead(user, j.New("command", "records", "limit", limit))
		if reply.Has("error") {
			return nil, failure{503, stringValue(reply.Get("error"))}
		}
		runs = append(runs, values(reply.Get("result"))...)
		sort.SliceStable(runs, func(i, j int) bool {
			return contextNumber(objectValue(runs[i]).Get("updatedAt")) > contextNumber(objectValue(runs[j]).Get("updatedAt"))
		})
		return runs[:min(len(runs), limit)], nil
	}
	id, ok := mediaItemID(r.URL.Path, "/api/runs/")
	if !ok {
		return nil, failure{404, "Run not found"}
	}
	facts, err := h.callback(ctx, "liveFacts", user, j.New("command", "playbook-run", "id", id))
	if err != nil {
		return nil, err
	}
	if run := objectValue(facts); run != nil {
		if !playbookVisible(run, user) {
			return nil, failure{404, "Run not found"}
		}
		facts, err := h.callback(ctx, "liveFacts", user, j.New("command", "playbook-detail", "id", id, "limit", limit))
		if err != nil {
			return nil, err
		}
		detail := objectValue(facts)
		events := []any{}
		for _, value := range values(detail.Get("events")) {
			event := objectValue(value)
			row := j.New()
			for _, key := range []string{"id", "runId", "eventType", "payload", "createdAt"} {
				if event.Has(key) {
					row.Set(key, event.Get(key))
				}
			}
			events = append(events, row)
		}
		result := j.New("run", playbookRunView(run), "steps", detail.Get("steps"), "events", events)
		for _, key := range []string{"inputs", "playbookHash", "reasoningEffort"} {
			if run.Has(key) {
				result.Set(key, run.Get(key))
			}
		}
		return result, nil
	}
	reply := h.liveViewRead(user, j.New("command", "record", "id", id))
	if reply.Has("error") {
		return nil, failure{503, stringValue(reply.Get("error"))}
	}
	if reply.Get("result") == nil {
		return nil, failure{404, "Run not found"}
	}
	events := h.liveViewRead(user, j.New("command", "events", "id", id, "limit", limit))
	return j.New("run", reply.Get("result"), "events", events.Get("result")), nil
}

func liveEventTime(event *j.Object) float64 {
	stamp, _ := time.Parse(time.RFC3339Nano, stringValue(event.Get("ts")))
	return float64(stamp.UnixMilli())
}

// The persisted inspector and live projections share the existing conversation
// owner. The remaining model host supplies only its captured request metadata.
func (h *Handler) liveInspection(user string, q *j.Object) *j.Object {
	if user != h.defaultUser {
		return j.New("result", j.New("error", "Subconscious inspection is available only to the primary account", "status", 403))
	}
	query := objectValue(q.Get("query")).Copy()
	query.Set("primaryUserId", h.defaultUser)
	query.Set("executionHost", q.Get("executionHost"))
	value, err := h.conversationState("inspect", query)
	if err != nil {
		return j.New("error", err.Error(), "storage", true)
	}
	result := objectValue(value)
	if result == nil || result.Has("error") {
		return j.New("result", value)
	}
	update := func(session *j.Object) error {
		live, err := h.liveRuns.Lookup("clara", stringValue(session.Get("id")), "")
		if err == nil && live != nil && live.Get("status") == "running" {
			session.Set("status", "running")
		}
		return err
	}
	if query.Get("command") == "sessions" {
		for _, value := range values(result.Get("sessions")) {
			if err := update(objectValue(value)); err != nil {
				return j.New("error", err.Error(), "storage", true)
			}
		}
		return j.New("result", result)
	}
	session := stringValue(query.Get("id"))
	pending := values(result.Get("pendingRunIds"))
	result.Del("pendingRunIds")
	runs := []any{}
	for _, value := range values(result.Get("runs")) {
		run, err := h.inspectedRun(objectValue(value), session, pending, objectValue(q.Get("snapshot")))
		if err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
		runs = append(runs, run)
	}
	result.Set("runs", runs)
	if err := update(objectValue(result.Get("session"))); err != nil {
		return j.New("error", err.Error(), "storage", true)
	}
	for _, value := range values(result.Get("children")) {
		if err := update(objectValue(value)); err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
	}
	return j.New("result", result)
}

func (h *Handler) inspectedRun(record *j.Object, session string, pending []any, captured *j.Object) (*j.Object, error) {
	id := stringValue(record.Get("id"))
	live, err := h.liveRuns.Lookup("clara", session, id)
	if err != nil {
		return nil, err
	}
	events := []any{}
	var request, finished, token *j.Object
	for _, value := range h.activity.recent("clara", 0) {
		envelope := objectValue(value)
		payload := objectValue(envelope.Get("event"))
		if payload.Get("userId") != "clara" || payload.Get("sessionId") != session || payload.Get("runId") != id {
			continue
		}
		if envelope.Get("type") != "llm.token" {
			events = append(events, j.New("eventType", envelope.Get("type"), "createdAt", liveEventTime(envelope), "payload", payload, "source", "live"))
		}
		switch envelope.Get("type") {
		case "llm.request.started":
			request = envelope
		case "llm.request.finished":
			finished = envelope
		case "llm.token", "llm.first_token":
			token = envelope
		}
	}
	var phase any
	if record.Get("status") == "running" {
		phase = "Run marked running; live phase unavailable"
		if live != nil && live.Get("status") == "running" {
			generated := token != nil && (request == nil || contextNumber(token.Get("seq")) > contextNumber(request.Get("seq"))) &&
				(finished == nil || contextNumber(token.Get("seq")) > contextNumber(finished.Get("seq"))) &&
				(captured.Get("runId") != id || !j.DeepEqual(captured.Get("requestIndex"), objectValue(token.Get("event")).Get("requestIndex")) || liveEventTime(token) >= contextNumber(captured.Get("capturedAt")))
			switch {
			case request != nil && (finished == nil || contextNumber(request.Get("seq")) > contextNumber(finished.Get("seq"))):
				phase = "Waiting for inference (admission or first token)"
				if generated {
					phase = "Generating"
				} else if captured.Get("runId") == id && j.DeepEqual(captured.Get("requestIndex"), objectValue(request.Get("event")).Get("requestIndex")) && contextNumber(captured.Get("capturedAt")) >= liveEventTime(request) {
					phase = "Waiting for first token (inference queue or prefill)"
				}
			case generated:
				phase = "Generating"
			case slices.ContainsFunc(pending, func(value any) bool { return stringValue(value) == id }):
				phase = "Waiting for tools or background work"
			case live.Get("phase") == "preparing":
				phase = "Preparing context"
			default:
				phase = "Between model requests"
			}
		}
	}
	if live != nil {
		for _, value := range values(live.Get("streamEvents")) {
			event := objectValue(value)
			if event.Get("type") == "context" {
				events = append(events, j.New("eventType", "context usage", "createdAt", live.Get("updatedAt"), "payload", event, "source", "live"))
			}
		}
	}
	result := j.New()
	for _, key := range []string{"id", "status", "createdAt", "updatedAt", "error"} {
		result.Set(key, record.Get(key))
	}
	result.Set("phase", phase)
	result.Set("events", events)
	return result, nil
}
