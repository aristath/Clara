package domains

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"strings"
	"syscall"

	calendar "github.com/aristath/go-calendar"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type agendaObservation struct {
	CalendarSync      json.RawMessage                        `json:"calendarSync,omitempty"`
	Automations       storage.DirectoryObservations          `json:"automations"`
	AutomationRecords map[string]map[string]bool             `json:"automationRecords"`
	Owner             string                                 `json:"owner"`
	Version           uint64                                 `json:"version"`
	EventRecords      map[string][]float64                   `json:"eventRecords"`
	TodoRecords       map[string]map[string]bool             `json:"todoRecords"`
	Events            map[string][]storage.DirectoryIdentity `json:"events"`
	Todos             map[string][]storage.DirectoryIdentity `json:"todos"`
}

func (h *Handler) agendaCheckpoint() *j.Object {
	h.agendaStateMu.Lock()
	defer h.agendaStateMu.Unlock()
	calendarState := h.calendarSyncGuard
	h.calendarSyncMu.Lock()
	service := h.calendarSync
	h.calendarSyncMu.Unlock()
	if service != nil {
		calendarState = j.New().Merge(calendarState).Merge(j.New("status", service.Status()))
	}
	var calendarData json.RawMessage
	if calendarState != nil {
		calendarData = j.Encode(calendarState)
	}
	state := wireObject(agendaObservation{CalendarSync: calendarData, Automations: h.agenda.Automations.Checkpoint(), AutomationRecords: h.agenda.Automations.KnownRecords(), Events: h.agenda.Events.Checkpoint(), Todos: h.agenda.Todos.Checkpoint(), EventRecords: h.agenda.Events.KnownRecords(), TodoRecords: h.agenda.Todos.KnownRecords()})
	encoded := string(j.Encode(state))
	if encoded != h.agendaStateJSON {
		h.agendaVersion++
		h.agendaStateJSON = encoded
	}
	state.Set("owner", h.agendaOwner)
	state.Set("version", h.agendaVersion)
	return state
}
func (h *Handler) observeAgenda(value any) error {
	if value == nil {
		return nil
	}
	var observation agendaObservation
	if err := decode(value, &observation); err != nil {
		return err
	}
	h.agenda.Automations.Observe(observation.Automations)
	h.agenda.Automations.ObserveRecords(observation.AutomationRecords)
	h.agenda.Events.Observe(observation.Events)
	h.agenda.Todos.Observe(observation.Todos)
	h.agenda.Events.ObserveRecords(observation.EventRecords)
	h.agenda.Todos.ObserveRecords(observation.TodoRecords)
	if len(observation.CalendarSync) > 0 {
		calendarState, err := j.Decode(observation.CalendarSync)
		if err != nil {
			return err
		}
		h.observeCalendarSync(objectValue(calendarState))
	}
	return nil
}

// The private transport carries the existing native request and reply envelopes.
// It never retries an uncertain mutation. All store consumers share this engine.
func (h *Handler) agendaCall(ctx context.Context, input *j.Object) *j.Object {
	if err := h.observeAgenda(input.Get("agenda")); err != nil {
		return j.New("error", err.Error())
	}
	q, _ := input.Get("request").(*j.Object)
	if q == nil {
		return j.New("error", "Expected agenda request")
	}
	q = q.Copy()
	if !q.Has("calendarConfig") {
		q.Set("calendarConfig", filepath.Join(h.appRoot, "data/calendar.json"))
	}
	h.canonicalAgenda(q)
	if reply := h.prepareAgenda(input, q, agendaMutation(q)); reply != nil {
		return reply
	}
	if input.Get("prepareOnly") == true {
		return j.New("result", nil)
	}
	if err := h.validateAgenda(q); err != nil {
		return j.New("result", j.New("error", err.Error()), "agenda", h.agendaCheckpoint())
	}
	var data []byte
	if q.Get("domain") == "todos" && q.Get("op") == "automation-create" {
		data = j.Encode(h.automationTodo(ctx, q))
	} else if q.Get("domain") == "calendar" && q.Get("op") != "cancel" {
		value, err := h.agendaCalendar(ctx, stringValue(q.Get("op")), q)
		if err != nil {
			data = j.Encode(j.New("error", err.Error()))
		} else {
			data = j.Encode(j.New("value", value))
		}
	} else {
		channel := h.agenda.Dispatch(j.Encode(q))
		agendaAdmitted(ctx)
		data = <-channel
	}
	reply, err := j.Decode(data)
	if err != nil {
		return j.New("error", err.Error())
	}
	if (q.Get("domain") == "events" || q.Get("domain") == "todos") && containsString([]string{"create", "update", "delete", "enqueue"}, stringValue(q.Get("op"))) {
		h.wakeAutomations(true)
	}
	return j.New("result", reply, "agenda", h.agendaCheckpoint())
}

func (h *Handler) calculation(parent context.Context, work func(context.Context) (any, error)) *j.Object {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(h.done, cancel)
	defer stop()
	defer cancel()
	value, err := work(ctx)
	if err != nil {
		return fileReply(nil, err)
	}
	return j.New("result", value)
}

func (h *Handler) calendarCall(ctx context.Context, input *j.Object) *j.Object {
	if input.Get("op") == "config" {
		config, err := calendar.LoadConfig(filepath.Join(h.appRoot, "data/calendar.json"))
		if err != nil {
			return j.New("error", err.Error())
		}
		return j.New("result", wireObject(config))
	}
	return h.calculation(ctx, func(ctx context.Context) (any, error) {
		if input.Get("op") == "normalize-event" {
			return h.normalizeEventInput(ctx, objectValue(input.Get("input")))
		}
		data, err := h.agenda.Calculate(ctx, j.Encode(input.Get("request")), filepath.Join(h.appRoot, "data/calendar.json"))
		if err != nil {
			return nil, err
		}
		return j.Decode(data)
	})
}

type agendaFailure struct {
	message string
	errno   int
}

func (e agendaFailure) Error() string { return e.message }
func (e agendaFailure) Unwrap() error {
	if e.errno < 0 {
		return syscall.Errno(-e.errno)
	}
	return nil
}

func nativeValue(data []byte) (any, error) {
	var reply struct {
		Value json.RawMessage `json:"value"`
		Error string          `json:"error"`
		Errno int             `json:"errno"`
	}
	if err := json.Unmarshal(data, &reply); err != nil {
		return nil, err
	}
	if reply.Error != "" {
		return nil, agendaFailure{reply.Error, reply.Errno}
	}
	return j.Decode(reply.Value)
}

func (h *Handler) agendaCalendar(ctx context.Context, op string, fields *j.Object) (any, error) {
	id := rand.Text()
	fields = fields.Copy()
	fields.Set("requestId", id)
	q := fields.Copy()
	q.Set("domain", "calendar")
	q.Set("op", op)
	if !q.Has("calendarConfig") {
		q.Set("calendarConfig", filepath.Join(h.appRoot, "data/calendar.json"))
	}
	h.canonicalAgenda(q)
	reply := h.agenda.Dispatch(j.Encode(q))
	agendaAdmitted(ctx)
	select {
	case data := <-reply:
		return nativeValue(data)
	case <-ctx.Done():
		<-h.agenda.Dispatch(j.Encode(j.New("domain", "calendar", "op", "cancel", "requestId", id)))
		return nil, errors.New("Calendar operation cancelled")
	}
}

// Non-finite JavaScript inputs must be checked before the native JSON boundary
// turns them into null. Resolve a missing update target before patch validation.
func (h *Handler) validateAgenda(q *j.Object) error {
	if q.Get("domain") != "todos" || q.Get("op") == "automation-create" {
		return nil
	}
	if q.Get("op") == "page" {
		if value, ok := objectValue(q.Get("options")).Get("limit").(float64); ok && (math.IsNaN(value) || math.IsInf(value, 0)) {
			return errors.New("limit must be between 1 and 500")
		}
	}
	key := "input"
	if q.Get("op") == "update" {
		key = "patch"
	}
	if value, ok := objectValue(q.Get(key)).Get("sortOrder").(float64); ok && (math.IsNaN(value) || math.IsInf(value, 0)) {
		if q.Get("op") == "update" {
			get := q.Copy()
			get.Set("op", "get")
			item, err := nativeValue(<-h.agenda.Dispatch(j.Encode(get)))
			if err != nil {
				return err
			}
			if item == nil {
				return nil
			}
		}
		return errors.New("sortOrder must be finite")
	}
	return nil
}

// Initial storage observations cross the private boundary before the requested
// operation. A lost preparation reply is harmless; an uncertain mutation is
// never replayed. This uses the existing opaque continuation/observation state.
func (h *Handler) prepareAgenda(input, q *j.Object, mutation bool) *j.Object {
	roots := map[string]string{}
	domain := stringValue(q.Get("domain"))
	if domain == "calendar-sync" {
		roots["events"] = stringValue(q.Get("directory"))
	}
	if domain == "events" || domain == "todos" {
		roots[domain] = stringValue(q.Get("directory"))
	}
	for _, domain := range []string{"events", "todos"} {
		if root := stringValue(q.Get(domain + "Directory")); root != "" {
			roots[domain] = root
		}
	}
	observation := objectValue(input.Get("agenda"))
	prepared := false
	for domain, root := range roots {
		if root == "" {
			continue
		}
		root, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		known := objectValue(observation.Get(domain))
		if known.Has(root) {
			continue
		}
		// Preserve the operation's native error/partial-result behavior when its
		// source cannot currently be established. Healthy stores still get guarded.
		if _, err := h.agendaRun(domain, "ensure", j.New("directory", root)); err == nil {
			prepared = true
		}
	}
	if prepared && mutation {
		return j.New("next", input.Copy(), "agenda", h.agendaCheckpoint())
	}
	return nil
}

// The automation execution host may lose its accepted creation reply. Reconcile
// the existing run metadata before allocating another todo; no extra receipt file.
func (h *Handler) automationTodo(ctx context.Context, q *j.Object) *j.Object {
	h.automationTodoMu.Lock()
	defer h.automationTodoMu.Unlock()
	id, idIsString := objectValue(objectValue(q.Get("input")).Get("metadata")).Get("automationRunId").(string)
	if idIsString {
		result, err := h.agendaRunContext(ctx, "todos", "queryResult", j.New("directory", q.Get("directory"), "now", q.Get("now"), "options", j.New("archived", "all")))
		if err == nil {
			for _, value := range values(objectValue(result).Get("items")) {
				item := objectValue(value)
				if objectValue(item.Get("metadata")).Get("automationRunId") == id {
					return j.New("value", j.New("id", item.Get("id")))
				}
			}
		}
		if err != nil || len(values(objectValue(result).Get("warnings"))) > 0 {
			return j.New("error", "Automation todo lookup unavailable; creation will retry", "code", "todo_storage")
		}
	}
	create := q.Copy()
	create.Set("op", "create")
	if err := h.validateAgenda(create); err != nil {
		return j.New("error", err.Error())
	}
	channel := h.agenda.Dispatch(j.Encode(create))
	agendaAdmitted(ctx)
	value, err := j.Decode(<-channel)
	if err != nil {
		return j.New("error", err.Error())
	}
	return objectValue(value)
}

func (h *Handler) normalizeEventInput(ctx context.Context, input *j.Object) (any, error) {
	event := j.New("id", float64(0), "title", input.Get("title"), "at", input.Get("at"))
	for key, fallback := range map[string]any{"description": "", "allDay": false, "duration": "", "recurrence": nil, "metadata": j.New()} {
		value := input.Get(key)
		if value == nil {
			value = fallback
		}
		event.Set(key, value)
	}
	for _, key := range []string{"inclusionRules", "additionalDates", "excludedDates", "exclusionRules", "exceptions"} {
		if input.Has(key) {
			event.Set(key, input.Get(key))
		}
	}
	value, err := h.dateQuery(ctx, j.New("operation", "normalizeEvent", "event", event))
	if err != nil {
		return nil, err
	}
	objectValue(value).Del("id")
	return value, nil
}

type agendaAdmissionKey struct{}

func agendaAdmitted(ctx context.Context) {
	if admit, ok := ctx.Value(agendaAdmissionKey{}).(func()); ok {
		admit()
	}
}
func agendaMutation(q *j.Object) bool {
	if q.Get("domain") == "calendar" {
		return false
	}
	switch q.Get("op") {
	case "ensure", "get", "record", "deletedAt", "snapshot", "query", "queryResult", "successor", "page", "matchesMany", "has", "pending", "nextAttemptAt", "close", "config":
		return false
	}
	return true
}

// Library handles keep independent caches, but the application's canonical
// event store is one shared view for HTTP, tools, sync and the legacy runtime.
func (h *Handler) canonicalAgenda(q *j.Object) {
	if q.Get("domain") == "automations" {
		root, err := filepath.Abs(stringValue(q.Get("directory")))
		if err == nil {
			relative, err := filepath.Rel(filepath.Join(h.root, "users"), root)
			parts := strings.Split(relative, string(filepath.Separator))
			if err == nil && len(parts) == 2 && parts[1] == "automations" {
				if user, err := h.userID(parts[0]); err == nil && user == parts[0] {
					q.Set("handle", "native")
				}
			}
		}
	}
	canonical, _ := filepath.Abs(filepath.Join(h.root, "shared/events"))
	same := func(value any) bool {
		path, ok := value.(string)
		if !ok || path == "" {
			return false
		}
		absolute, err := filepath.Abs(path)
		return err == nil && absolute == canonical
	}
	if (q.Get("domain") == "events" || q.Get("domain") == "calendar-sync") && same(q.Get("directory")) {
		q.Set("handle", "")
	}
	if same(q.Get("eventsDirectory")) {
		q.Set("eventHandle", "")
	}
}
