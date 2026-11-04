package automations

import (
	"context"
	"errors"
	"fmt"
	"math"
)

type schedule struct {
	due      []any
	next     any
	warnings []any
}

func newSchedule() *schedule { return &schedule{due: []any{}, warnings: []any{}} }
func (s *schedule) earlier(v any) {
	if v != nil && (s.next == nil || num(v) < num(s.next)) {
		s.next = v
	}
}
func scheduled(event *Object, at float64) *Object { return newObject("event", event, "epochMs", at) }

type scheduleRule struct {
	id   string
	rule *Object
	err  error
}

// Calculations retain only a rule snapshot and source callbacks, never the store.
type scheduleCalculation struct {
	rules       []scheduleRule
	inventory   error
	query       *Object
	now         float64
	config      string
	ctx         context.Context
	todos       func(string) ([]any, error)
	occurrences func(context.Context, *Object) (*Object, error)
}

func (s *store) snapshotSchedule(q *Object, now float64) (any, error) {
	if !safe(now) || now < 0 {
		return nil, errors.New("automation_scheduler_time_invalid")
	}
	rows, e := s.files.metadata("rules", true)
	if e != nil {
		return nil, e
	}
	snapshot := &scheduleCalculation{query: obj(clone(q)), now: now, config: s.config, ctx: s.files.engine.ctx, todos: s.files.engine.Todos, occurrences: s.files.engine.Occurrences, inventory: s.files.completeInventory("rules")}
	for _, meta := range rows {
		rule, err := s.get("rules", meta.Get("id"))
		snapshot.rules = append(snapshot.rules, scheduleRule{id: text(meta.Get("id")), rule: rule, err: err})
	}
	return snapshot, nil
}

// Resolve schedule work after releasing the engine lock. All other replies are
// already complete when their store operation returns.
func calculateSchedule(value any, err error) (any, error) {
	if calculation, ok := value.(*scheduleCalculation); ok && err == nil {
		return calculation.calculate()
	}
	return value, err
}

func (s *scheduleCalculation) calculate() (any, error) {
	q, now := s.query, s.now
	out := newSchedule()
	if s.inventory != nil {
		out.warnings = append(out.warnings, s.inventory.Error())
		out.earlier(now + 3000)
	}
	for _, entry := range s.rules {
		if err := s.ctx.Err(); err != nil {
			return nil, err
		}
		rule, err := entry.rule, entry.err
		var part *schedule
		if err == nil && rule != nil {
			switch obj(rule.Get("trigger")).Get("kind") {
			case "time":
				part, err = s.timeSchedule(rule, now, num(q.Get("catchupMs")))
			case "todo":
				if obj(rule.Get("trigger")).Get("event") == "due" {
					part, err = s.todoSchedule(rule, q, now)
				}
			case "calendar":
				if obj(rule.Get("trigger")).Get("event") == "starting" {
					part, err = s.calendarSchedule(rule, q, now)
				}
			}
		}
		if err != nil {
			if s.ctx.Err() != nil {
				return nil, s.ctx.Err()
			}
			out.warnings = append(out.warnings, "Automation schedule invalid for "+entry.id+": "+err.Error())
			out.earlier(now + 3000)
			continue
		}
		if part != nil {
			out.due = append(out.due, part.due...)
			out.warnings = append(out.warnings, part.warnings...)
			out.earlier(part.next)
		}
	}
	return newObject("due", out.due, "nextEpochMs", out.next, "warnings", out.warnings), nil
}
func (s *scheduleCalculation) timeSchedule(rule *Object, now, catchup float64) (*schedule, error) {
	out := newSchedule()
	trigger := obj(rule.Get("trigger"))
	at, e := plain(trigger.Get("at"), "automation_time_invalid")
	if e != nil {
		return nil, e
	}
	makeEvent := func(epoch float64, date any) *Object {
		return newObject("id", fmt.Sprintf("time:%s:%s", text(rule.Get("id")), jsText(epoch)), "kind", "time", "occurredAt", epoch, "targetRuleId", rule.Get("id"), "payload", newObject("source", "core_scheduler", "scheduledFor", epoch, "at", date))
	}
	if trigger.Get("recurrence") == nil {
		values, e := calendarValue(s.ctx, s.config, newObject("operation", "dates", "dates", []any{at}))
		if e != nil {
			return nil, e
		}
		epoch := num(obj(arr(values)[0]).Get("epochMs"))
		if epoch <= now && epoch >= now-catchup {
			out.due = append(out.due, scheduled(makeEvent(epoch, at), epoch))
		}
		if epoch > now {
			out.next = epoch
		}
		return out, nil
	}
	recurrence, e := plain(trigger.Get("recurrence"), "automation_recurrence_invalid")
	if e != nil {
		return nil, e
	}
	previous, e := calendarCall(s.ctx, s.config, newObject("operation", "adjacent", "at", at, "rule", recurrence, "instant", now, "inclusive", true, "direction", "previous"))
	if e != nil {
		return nil, e
	}
	next, e := calendarCall(s.ctx, s.config, newObject("operation", "adjacent", "at", at, "rule", recurrence, "instant", now, "inclusive", false, "direction", "next"))
	if e != nil {
		return nil, e
	}
	if previous != nil && num(previous.Get("startEpochMs")) >= now-catchup {
		epoch := num(previous.Get("startEpochMs"))
		out.due = append(out.due, scheduled(makeEvent(epoch, previous.Get("at")), epoch))
	}
	if next != nil {
		out.next = next.Get("startEpochMs")
	}
	return out, nil
}
func leadMinutes(rule *Object) float64 {
	v := obj(rule.Get("trigger")).Get("minutesBefore")
	if !safe(v) || num(v) < 0 {
		return 0
	}
	return num(v)
}
func (s *scheduleCalculation) todoSchedule(rule, q *Object, now float64) (*schedule, error) {
	out := newSchedule()
	if s.todos == nil {
		return nil, errors.New("Todo schedule source is unavailable")
	}
	items, e := s.todos(text(q.Get("todosDirectory")))
	if e != nil {
		return nil, e
	}
	dated := []*Object{}
	dates := []any{}
	for _, v := range items {
		item := obj(v)
		if item.Get("dueAt") != nil {
			dated = append(dated, item)
			dates = append(dates, item.Get("dueAt"))
		}
	}
	if len(dates) == 0 {
		return out, nil
	}
	values, e := calendarValue(s.ctx, s.config, newObject("operation", "dates", "dates", dates))
	if e != nil {
		return nil, e
	}
	lead := leadMinutes(rule)
	for i, item := range dated {
		due := num(obj(arr(values)[i]).Get("epochMs"))
		epoch := due - lead*60000
		if epoch < 0 {
			continue
		}
		payload := newObject("event", "due", "minutesBefore", lead, "todoId", item.Get("id"), "title", item.Get("title"), "description", item.Get("description"), "priority", item.Get("priority"), "tags", item.Get("tags"), "dependencyIds", item.Get("dependencyIds"), "dueAt", item.Get("dueAt"), "dueFor", due, "scheduledFor", epoch, "source", "core_scheduler")
		event := newObject("id", fmt.Sprintf("todo-due:%s:%s:%s:%s", text(rule.Get("id")), jsText(item.Get("id")), jsText(due), jsText(lead)), "kind", "todo", "occurredAt", epoch, "targetRuleId", rule.Get("id"), "payload", payload)
		if !matches(rule, event) {
			continue
		}
		if epoch <= now && epoch >= now-num(q.Get("catchupMs")) {
			out.due = append(out.due, scheduled(event, epoch))
		} else if epoch > now {
			out.earlier(epoch)
		}
	}
	return out, nil
}
func (s *scheduleCalculation) calendarSchedule(rule, q *Object, now float64) (*schedule, error) {
	out := newSchedule()
	if s.occurrences == nil {
		return nil, errors.New("Calendar schedule source is unavailable")
	}
	lead := leadMinutes(rule)
	query := newObject("op", "occurrences", "eventsDirectory", q.Get("eventsDirectory"), "eventHandle", q.Get("eventHandle"), "calendarConfig", s.config, "from", math.Max(0, now-num(q.Get("catchupMs"))+lead*60000), "to", now+num(q.Get("maxRescanMs"))+lead*60000, "startsOnly", true)
	latest := map[float64]*Object{}
	order := []float64{}
	for {
		page, e := s.occurrences(s.ctx, query)
		if e != nil {
			return nil, e
		}
		if !query.Has("cursor") {
			out.warnings = append(out.warnings, arr(page.Get("warnings"))...)
		}
		for _, v := range arr(page.Get("occurrences")) {
			row := obj(v)
			start := num(row.Get("startEpochMs"))
			epoch := start - lead*60000
			if epoch < 0 {
				continue
			}
			location := any(nil)
			if value := obj(row.Get("metadata")).Get("location"); value != nil {
				if _, ok := value.(string); ok {
					location = value
				}
			}
			payload := newObject("event", "starting", "minutesBefore", lead, "eventId", row.Get("itemId"), "calendarId", "clara", "title", row.Get("title"), "description", row.Get("description"), "allDay", row.Get("allDay"), "at", row.Get("at"), "seriesAt", row.Get("seriesAt"), "duration", row.Get("duration"), "location", location, "startsAt", start, "scheduledFor", epoch, "source", "core_scheduler")
			event := newObject("id", fmt.Sprintf("calendar-start:%s:%s:%s:%s", text(rule.Get("id")), jsText(row.Get("itemId")), jsText(start), jsText(lead)), "kind", "calendar", "occurredAt", epoch, "targetRuleId", rule.Get("id"), "payload", payload)
			if !matches(rule, event) {
				continue
			}
			if epoch <= now && epoch >= now-num(q.Get("catchupMs")) {
				id := num(row.Get("itemId"))
				current := latest[id]
				if current == nil {
					order = append(order, id)
				}
				if current == nil || epoch > num(current.Get("epochMs")) {
					latest[id] = scheduled(event, epoch)
				}
			} else if epoch > now {
				out.earlier(epoch)
			}
		}
		cursor := page.Get("nextCursor")
		if cursor == nil || cursor == "" {
			break
		}
		query.Set("cursor", cursor)
	}
	for _, id := range order {
		out.due = append(out.due, latest[id])
	}
	return out, nil
}
