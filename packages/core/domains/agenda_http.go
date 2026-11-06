package domains

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) agendaRun(domain, op string, fields *j.Object) (any, error) {
	return h.agendaRunContext(h.done, domain, op, fields)
}
func (h *Handler) agendaRunContext(ctx context.Context, domain, op string, fields *j.Object) (any, error) {
	q := j.New("domain", domain, "op", op, "directory", filepath.Join(h.root, "shared", domain), "calendarConfig", filepath.Join(h.appRoot, "data/calendar.json"))
	if fields != nil {
		q.Merge(fields)
	}
	h.canonicalAgenda(q)
	if err := h.validateAgenda(q); err != nil {
		return nil, err
	}
	channel := h.agenda.Dispatch(j.Encode(q))
	agendaAdmitted(ctx)
	return nativeValue(<-channel)
}
func (h *Handler) dateQuery(ctx context.Context, request *j.Object) (any, error) {
	data, err := h.agenda.Calculate(ctx, j.Encode(request), filepath.Join(h.appRoot, "data/calendar.json"))
	if err != nil {
		return nil, err
	}
	return j.Decode(data)
}
func objectValue(value any) *j.Object { object, _ := value.(*j.Object); return object }
func values(value any) []any          { array, _ := value.([]any); return array }
func truthy(value any) bool {
	switch value := value.(type) {
	case nil:
		return false
	case bool:
		return value
	case string:
		return value != ""
	case float64:
		return value != 0 && !math.IsNaN(value)
	default:
		return true
	}
}

func (h *Handler) agendaHTTP(r *http.Request, user string) (int, any, error) {
	path := r.URL.Path
	dispatch := path
	for _, domain := range []string{"events", "todos"} {
		if suffix, ok := strings.CutPrefix(path, "/api/"+domain+"/"); ok && suffix != "" && !strings.Contains(suffix, "/") {
			dispatch = "/api/" + domain + "/[id]"
		}
	}
	switch r.Method + " " + dispatch {
	case "GET /api/events", "POST /api/events", "GET /api/events/[id]", "PATCH /api/events/[id]", "DELETE /api/events/[id]", "GET /api/todos", "POST /api/todos", "PATCH /api/todos/[id]", "DELETE /api/todos/[id]":
		return h.agendaItemsHTTP(r, user)
	case "GET /api/calendar", "POST /api/calendar/preview", "POST /api/calendar/normalize", "GET /api/calendar/sync", "POST /api/calendar/sync":
	default:
		return notFound()
	}

	if path == "/api/calendar/sync" {
		action := "calendarSyncStatus"
		if r.Method == "POST" {
			action = "runCalendarSync"
		} else if r.Method != "GET" {
			return notFound()
		}
		value, err := h.callback(r.Context(), action, user, nil)
		return 200, value, err
	}
	if path == "/api/calendar" && r.Method == "GET" {
		return h.calendarHTTP(r)
	}
	if path == "/api/calendar/normalize" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		value, err := h.normalizeEventInput(r.Context(), input)
		if err != nil {
			return 0, nil, failure{400, err.Error()}
		}
		return 200, value, nil
	}
	if path == "/api/calendar/preview" && r.Method == "POST" {
		return h.previewHTTP(r)
	}
	return h.agendaItemsHTTP(r, user)
}
func (h *Handler) agendaItemsHTTP(r *http.Request, user string) (int, any, error) {
	path := r.URL.Path
	domain := ""
	for _, candidate := range []string{"events", "todos"} {
		if path == "/api/"+candidate || strings.HasPrefix(path, "/api/"+candidate+"/") {
			domain = candidate
			break
		}
	}
	if domain == "" {
		return notFound()
	}
	singular := strings.TrimSuffix(domain, "s")
	segment := strings.TrimPrefix(path, "/api/"+domain)
	if segment == "" {
		switch r.Method {
		case "GET":
			if domain == "todos" {
				return h.todosHTTP(r)
			}
			value, err := h.httpAgendaRun(r, "events", "queryResult", j.New("options", j.New("query", optionalQuery(r.URL.Query(), "q"))))
			if err != nil {
				return 0, nil, err
			}
			snapshot := objectValue(value)
			value, err = h.dateQuery(r.Context(), j.New("operation", "normalizeEvents", "query", j.New("events", snapshot.Get("items"))))
			if err != nil {
				return 0, nil, err
			}
			result := objectValue(value)
			return 200, j.New("events", result.Get("events"), "warnings", append(values(snapshot.Get("warnings")), values(result.Get("warnings"))...)), nil
		case "POST":
			body, err := body(r)
			if err != nil {
				return 0, nil, err
			}
			title, ok := body.Get("title").(string)
			if !ok || j.Trim(title) == "" {
				return 0, nil, failure{400, "title is required"}
			}
			if domain == "events" && !truthy(body.Get("at")) {
				return 0, nil, failure{400, "at (date) is required"}
			}
			item, err := h.httpAgendaRun(r, domain, "create", j.New("input", httpAgendaInput(domain, body, false)))
			if err != nil {
				return 0, nil, failure{400, err.Error()}
			}
			h.agendaChanged(r.Context(), user)
			return 201, item, nil
		default:
			return notFound()
		}
	}
	if !strings.HasPrefix(segment, "/") || strings.Contains(segment[1:], "/") || len(segment) < 2 {
		return notFound()
	}
	raw, err := url.PathUnescape(segment[1:])
	if err != nil {
		raw = segment[1:]
	}
	number := j.Number(raw)
	if _, ok := number.(string); ok {
		number = j.IntegerString(raw)
	}
	id, valid := number.(float64)
	if !valid || math.IsInf(id, 0) || math.IsNaN(id) || math.Trunc(id) != id || id <= 0 {
		return 0, nil, failure{400, "invalid " + singular + " id"}
	}
	switch r.Method {
	case "GET":
		if domain != "events" {
			return notFound()
		}
		item, err := h.httpAgendaRun(r, domain, "get", j.New("id", id))
		if err != nil {
			return 0, nil, err
		}
		if item == nil {
			return 0, nil, failure{404, singular + " not found"}
		}
		normalized, err := h.normalizeEventInput(r.Context(), objectValue(item))
		if err != nil {
			return 0, nil, err
		}
		objectValue(normalized).Set("id", id)
		return 200, normalized, nil
	case "PATCH":
		body, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		item, err := h.httpAgendaRun(r, domain, "update", j.New("id", id, "patch", httpAgendaInput(domain, body, true)))
		if err != nil {
			return 0, nil, failure{400, err.Error()}
		}
		if item == nil {
			return 0, nil, failure{404, singular + " not found"}
		}
		h.agendaChanged(r.Context(), user)
		return 200, item, nil
	case "DELETE":
		deleted, err := h.httpAgendaRun(r, domain, "delete", j.New("id", id))
		if err != nil {
			return 0, nil, err
		}
		if deleted != true {
			return 0, nil, failure{404, singular + " not found"}
		}
		h.agendaChanged(r.Context(), user)
		return 200, j.New("ok", true), nil
	default:
		return notFound()
	}
}

// HTTP intentionally filters optional fields as the predecessor handlers did;
// native stores remain responsible for normalization and domain validation.
func httpAgendaInput(domain string, body *j.Object, patch bool) *j.Object {
	input := j.New()
	for _, key := range []string{"title", "description"} {
		if value, ok := body.Get(key).(string); ok {
			input.Set(key, value)
		}
	}
	for _, key := range []string{"metadata", "recurrence"} {
		value := body.Get(key)
		if objectValue(value) != nil || patch && key == "recurrence" && body.Has(key) && value == nil || domain == "todos" && key == "recurrence" && body.Has(key) && value == nil {
			input.Set(key, value)
		}
	}
	if domain == "events" {
		if patch {
			if _, ok := body.Get("allDay").(bool); ok {
				input.Set("allDay", body.Get("allDay"))
			}
		} else {
			input.Set("allDay", body.Get("allDay") == true)
		}
		if value := body.Get("at"); !patch || objectValue(value) != nil {
			input.Set("at", value)
		} else if _, ok := value.(string); ok {
			input.Set("at", value)
		}
		if value, ok := body.Get("duration").(string); ok {
			input.Set("duration", value)
		} else if patch && body.Has("duration") && body.Get("duration") == nil {
			input.Set("duration", nil)
		}
		for _, key := range []string{"inclusionRules", "additionalDates", "excludedDates", "exclusionRules", "exceptions"} {
			if body.Has(key) {
				input.Set(key, body.Get(key))
			}
		}
	} else {
		if !patch {
			if requestID, ok := body.Get("requestId").(string); ok {
				input.Set("requestId", requestID)
			}
		}
		for _, key := range []string{"done", "archived"} {
			if patch {
				if _, ok := body.Get(key).(bool); ok {
					input.Set(key, body.Get(key))
				}
			} else {
				input.Set(key, body.Get(key) == true)
			}
		}
		if value, ok := body.Get("priority").(string); ok {
			input.Set("priority", value)
		}
		for _, key := range []string{"tags", "dependencyIds"} {
			if value, ok := body.Get(key).([]any); ok {
				input.Set(key, value)
			}
		}
		value := body.Get("dueAt")
		if objectValue(value) != nil {
			input.Set("dueAt", value)
		} else if _, ok := value.(string); ok {
			input.Set("dueAt", value)
		} else if body.Has("dueAt") && value == nil {
			input.Set("dueAt", nil)
		}
		if value, ok := body.Get("sortOrder").(float64); ok {
			input.Set("sortOrder", value)
		} else if patch && body.Has("sortOrder") && body.Get("sortOrder") == nil {
			input.Set("sortOrder", nil)
		}
	}
	return input
}
func optionalQuery(query url.Values, key string) any {
	if query.Has(key) {
		return query.Get(key)
	}
	return nil
}
func (h *Handler) todosHTTP(r *http.Request) (int, any, error) {
	query := r.URL.Query()
	for key, allowed := range map[string][]string{"done": {"true", "false"}, "archived": {"true", "false", "all"}} {
		if query.Has(key) {
			valid := false
			for _, value := range allowed {
				if query.Get(key) == value {
					valid = true
				}
			}
			if !valid {
				separator := " or "
				if key == "archived" {
					return 0, nil, failure{400, "archived must be true, false, or all"}
				}
				return 0, nil, failure{400, key + " must be " + strings.Join(allowed, separator)}
			}
		}
	}
	options := j.New("query", optionalQuery(query, "q"), "displayQuery", optionalQuery(query, "display_q"), "archived", query.Get("archived") == "true", "cursor", optionalQuery(query, "cursor"))
	if query.Get("archived") == "all" {
		options.Set("archived", "all")
	}
	if query.Has("done") {
		options.Set("done", query.Get("done") == "true")
	}
	if query.Has("limit") {
		options.Set("limit", j.IntegerString(query.Get("limit")))
	}
	value, err := h.httpAgendaRun(r, "todos", "page", j.New("options", options))
	if err != nil {
		return 0, nil, failure{400, err.Error()}
	}
	page := objectValue(value)
	items, warnings := values(page.Get("items")), values(page.Get("warnings"))
	related := []any{}
	if query.Get("related") == "1" {
		seen := map[float64]bool{}
		pending := []any{}
		for _, item := range items {
			row := objectValue(item)
			seen[row.Get("id").(float64)] = true
			pending = append(pending, values(row.Get("dependencyIds"))...)
		}
		for len(pending) > 0 {
			id := pending[len(pending)-1].(float64)
			pending = pending[:len(pending)-1]
			if seen[id] {
				continue
			}
			seen[id] = true
			dependency, err := h.httpAgendaRun(r, "todos", "get", j.New("id", id))
			if err != nil || dependency == nil {
				warnings = append(warnings, fmt.Sprintf("Dependency %.0f is unavailable", id))
				continue
			}
			related = append(related, dependency)
			pending = append(pending, values(objectValue(dependency).Get("dependencyIds"))...)
		}
	}
	dated, events := []*j.Object{}, []any{}
	for _, item := range append(append([]any{}, items...), related...) {
		row := objectValue(item)
		if truthy(row.Get("dueAt")) {
			dated = append(dated, row)
			events = append(events, j.New("id", row.Get("id"), "title", row.Get("title"), "at", row.Get("dueAt")))
		}
	}
	if len(dated) > 0 {
		normalized, err := h.dateQuery(r.Context(), j.New("operation", "normalizeEvents", "query", j.New("events", events)))
		if err != nil {
			return 0, nil, failure{400, err.Error()}
		}
		result := objectValue(normalized)
		dates := map[float64]any{}
		for _, item := range values(result.Get("events")) {
			row := objectValue(item)
			dates[row.Get("id").(float64)] = row.Get("at")
		}
		for _, item := range dated {
			item.Set("dueAt", dates[item.Get("id").(float64)])
		}
		warnings = append(warnings, values(result.Get("warnings"))...)
	}
	return 200, j.New("todos", items, "nextCursor", page.Get("nextCursor"), "warnings", warnings, "related", related), nil
}

var integerRange = regexp.MustCompile(`^[-+]?\d+$`)

func (h *Handler) calendarHTTP(r *http.Request) (int, any, error) {
	query := r.URL.Query()
	fields := j.New("eventsDirectory", filepath.Join(h.root, "shared/events"), "todosDirectory", filepath.Join(h.root, "shared/todos"), "query", optionalQuery(query, "q"), "cursor", optionalQuery(query, "cursor"), "from", float64(-8640000000000000), "to", float64(8640000000000000), "anchorOnly", true)
	if stores, ok := r.Context().Value(agendaStoresKey{}).(agendaStores); ok {
		if stores.events != "" {
			fields.Set("eventsDirectory", stores.events)
			fields.Set("eventHandle", stores.handle)
		}
		if stores.todos != "" {
			fields.Set("todosDirectory", stores.todos)
		}
	}
	if query.Has("from") || query.Has("to") {
		if !query.Has("from") || !query.Has("to") {
			return 0, nil, failure{400, "calendar range requires both from and to"}
		}
		for _, key := range []string{"from", "to"} {
			raw := query.Get(key)
			var value any = raw
			if integerRange.MatchString(raw) {
				value = j.Number(raw)
				if !j.SafeInteger(value) {
					return 0, nil, failure{400, "invalid calendar range"}
				}
			}
			fields.Set(key, value)
		}
		from, fromNumeric := fields.Get("from").(float64)
		to, toNumeric := fields.Get("to").(float64)
		if fromNumeric && toNumeric && to <= from {
			return 0, nil, failure{400, "invalid calendar range"}
		}
		fields.Set("anchorOnly", false)
	}
	// Guard healthy sources before projection; an unavailable source remains a
	// native partial-result warning, never an authoritative empty collection.
	for _, domain := range []string{"events", "todos"} {
		_, _ = h.agendaRun(domain, "ensure", j.New("directory", fields.Get(domain+"Directory")))
	}
	if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
		return 0, nil, err
	}
	value, err := h.agendaCalendar(r.Context(), "entries", fields)
	if err != nil {
		return 0, nil, err
	}
	config := h.calendarCall(r.Context(), j.New("op", "config"))
	if config.Get("error") != nil {
		return 0, nil, fmt.Errorf("%s", config.Get("error"))
	}
	result := objectValue(value)
	result.Set("timeZone", objectValue(config.Get("result")).Get("timeZone"))
	if result.Get("warnings") == nil {
		result.Set("warnings", []any{})
	}
	return 200, result, nil
}
func (h *Handler) previewHTTP(r *http.Request) (int, any, error) {
	input, err := body(r)
	if err != nil {
		return 0, nil, err
	}
	duration := input.Get("duration")
	if duration == nil {
		duration = ""
	}
	if input.Has("endAt") {
		value, err := h.dateQuery(r.Context(), j.New("operation", "durationBetween", "from", input.Get("at"), "to", input.Get("endAt"), "allDay", input.Get("allDay") == true))
		if err != nil {
			return 0, nil, failure{400, err.Error()}
		}
		duration = objectValue(value).Get("duration")
	}
	value, err := h.dateQuery(r.Context(), j.New("operation", "bounds", "events", []any{j.New("id", float64(0), "title", "Event preview", "at", input.Get("at"), "duration", duration, "allDay", input.Get("allDay") == true)}))
	if err != nil {
		return 0, nil, failure{400, err.Error()}
	}
	rows := values(value)
	if len(rows) == 0 {
		return 200, nil, nil
	}
	return 200, rows[0], nil
}
func (h *Handler) agendaChanged(ctx context.Context, user string) {
	// The native dispatcher sees store changes even if its Node subscriber is
	// reconnecting. The latter still owns its physical callbacks until M5.
	<-h.agenda.Automations.Dispatch(j.Encode(j.New("op", "executionWake", "schedule", true)))
	if h.effect != nil {
		_, _ = h.callback(context.WithoutCancel(ctx), "agendaChanged", user, nil)
	}
}

// Disposable mixed-runtime fixtures use the same explicit store roots supported
// by the private native clients. Browser requests cannot supply this context.
type agendaStoresKey struct{}
type agendaStores struct{ events, handle, todos string }

func WithAgendaStores(ctx context.Context, events, handle, todos string) context.Context {
	return context.WithValue(ctx, agendaStoresKey{}, agendaStores{events, handle, todos})
}
func (h *Handler) httpAgendaRun(r *http.Request, domain, op string, fields *j.Object) (any, error) {
	if fields == nil {
		fields = j.New()
	} else {
		fields = fields.Copy()
	}
	if stores, ok := r.Context().Value(agendaStoresKey{}).(agendaStores); ok {
		if domain == "events" && stores.events != "" {
			fields.Set("directory", stores.events)
			fields.Set("handle", stores.handle)
		}
		if domain == "todos" && stores.todos != "" {
			fields.Set("directory", stores.todos)
		}
	}
	if op != "ensure" {
		root := stringValue(fields.Get("directory"))
		if root == "" {
			root = filepath.Join(h.root, "shared", domain)
		}
		if _, err := h.agendaRun(domain, "ensure", j.New("directory", root)); err != nil {
			return nil, err
		}
		if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
			return nil, err
		}
	}
	return h.agendaRun(domain, op, fields)
}
