package automations

import (
	"context"
	"errors"
	calendar "github.com/aristath/go-calendar"
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"sort"
	"strings"
)

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var eventTypePattern = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,99}$`)
var authorities = []string{"observation", "recommendation", "preparation", "confirmation", "execution"}

func ruleID(v any, code string) (string, error) {
	s := strings.ToLower(trim(text(v)))
	if !uuidPattern.MatchString(s) {
		return "", errors.New(code)
	}
	return s, nil
}
func revision(v any) (float64, error) {
	return requiredInt(v, 1, 9007199254740991, "automation_revision_invalid")
}
func stringList(v any, max int, code string) ([]any, error) {
	a, ok := v.([]any)
	if !ok || len(a) == 0 || len(a) > 50 {
		return nil, errors.New(code)
	}
	r := []any{}
	seen := map[string]bool{}
	for _, x := range a {
		s, e := bounded(x, max, code, false)
		if e != nil {
			return nil, e
		}
		k := lower(s)
		if seen[k] {
			return nil, errors.New(code)
		}
		seen[k] = true
		r = append(r, s)
	}
	return r, nil
}
func optionalString(out *Object, source *Object, key string, max int, code string, multi bool) error {
	v := source.Get(key)
	if v == nil || v == "" {
		return nil
	}
	s, e := bounded(v, max, code, multi)
	if e == nil {
		out.Set(key, s)
	}
	return e
}
func optionalInt(out, source *Object, key string, min, max float64, code string) error {
	if !source.Has(key) {
		return nil
	}
	n, e := requiredInt(source.Get(key), min, max, code)
	if e == nil {
		out.Set(key, n)
	}
	return e
}
func optionalList(out, source *Object, key string, max int, code string) error {
	if !source.Has(key) {
		return nil
	}
	a, e := stringList(source.Get(key), max, code)
	if e == nil {
		out.Set(key, a)
	}
	return e
}
func calendarValue(ctx context.Context, path string, q *Object) (any, error) {
	config, e := calendar.LoadConfig(path)
	if e != nil {
		return nil, e
	}
	b, e := calendar.ResponseBytes(ctx, j.Encode(q), config)
	if e != nil {
		return nil, e
	}
	return j.Decode(b)
}
func calendarCall(ctx context.Context, path string, q *Object) (*Object, error) {
	v, e := calendarValue(ctx, path, q)
	return obj(v), e
}
func normalizeTrigger(v any, path string) (*Object, error) {
	source, e := plain(v, "automation_trigger_invalid")
	if e != nil {
		return nil, e
	}
	kind, e := oneOf(source.Get("kind"), []string{"time", "calendar", "todo", "clara"}, "automation_trigger_kind_invalid")
	if e != nil {
		return nil, e
	}
	out := newObject("kind", kind)
	switch kind {
	case "time":
		if e = unknown(source, []string{"kind", "at", "recurrence"}, "automation_trigger_field_invalid"); e != nil {
			return nil, e
		}
		q := newObject("operation", "normalizeDate", "at", source.Get("at"), "requireComplete", true)
		if source.Get("recurrence") != nil {
			q.Set("rule", source.Get("recurrence"))
		}
		result, e := calendarCall(context.Background(), path, q)
		if e != nil {
			return nil, e
		}
		out.Set("at", result.Get("at"))
		out.Set("recurrence", result.Get("recurrence"))
	case "calendar", "todo":
		allowed := []string{"kind", "event", "minutesBefore", "query"}
		events := []string{"created", "updated", "deleted", "starting"}
		code := "automation_calendar_event_invalid"
		leadEvent := "starting"
		if kind == "todo" {
			allowed = []string{"kind", "event", "minutesBefore", "todoId", "tags"}
			events = []string{"created", "updated", "completed", "reopened", "due"}
			code = "automation_todo_event_invalid"
			leadEvent = "due"
		}
		if e = unknown(source, allowed, "automation_trigger_field_invalid"); e != nil {
			return nil, e
		}
		event, e := oneOf(source.Get("event"), events, code)
		if e != nil {
			return nil, e
		}
		out.Set("event", event)
		if e = optionalInt(out, source, "minutesBefore", 0, 43200, "automation_minutes_before_invalid"); e != nil {
			return nil, e
		}
		if event != leadEvent && out.Has("minutesBefore") {
			return nil, errors.New("automation_minutes_before_unexpected")
		}
		if kind == "calendar" {
			e = optionalString(out, source, "query", 500, "automation_query_invalid", false)
		} else {
			e = optionalInt(out, source, "todoId", 1, 9007199254740991, "automation_todo_id_invalid")
			if e == nil {
				e = optionalList(out, source, "tags", 100, "automation_tags_invalid")
			}
		}
		if e != nil {
			return nil, e
		}
	case "clara":
		if e = unknown(source, []string{"kind", "eventTypes"}, "automation_trigger_field_invalid"); e != nil {
			return nil, e
		}
		a, e := stringList(source.Get("eventTypes"), 100, "automation_clara_event_types_invalid")
		if e != nil {
			return nil, e
		}
		for _, x := range a {
			if !eventTypePattern.MatchString(text(x)) {
				return nil, errors.New("automation_clara_event_type_invalid")
			}
		}
		out.Set("eventTypes", a)
	}
	return out, nil
}
func normalizeAction(v any) (*Object, error) {
	source, e := plain(v, "automation_action_invalid")
	if e != nil {
		return nil, e
	}
	kind := text(source.Get("kind"))
	out := newObject("kind", kind)
	var allowed []string
	switch kind {
	case "record":
		allowed = []string{"kind"}
	case "notify":
		allowed = []string{"kind", "title", "body"}
	case "todo_create":
		allowed = []string{"kind", "title", "description", "tags"}
	case "ask_clara":
		allowed = []string{"kind", "prompt"}
	default:
		return nil, errors.New("automation_action_kind_invalid")
	}
	if e = unknown(source, allowed, "automation_action_field_invalid"); e != nil {
		return nil, e
	}
	type textField struct {
		key   string
		max   int
		code  string
		multi bool
	}
	var fields []textField
	switch kind {
	case "notify":
		fields = []textField{{"title", 160, "automation_notification_title_invalid", false}, {"body", 4000, "automation_notification_body_invalid", true}}
	case "todo_create":
		fields = []textField{{"title", 500, "automation_todo_title_invalid", false}}
	case "ask_clara":
		fields = []textField{{"prompt", 4000, "automation_prompt_invalid", true}}
	}
	for _, f := range fields {
		s, e := bounded(source.Get(f.key), f.max, f.code, f.multi)
		if e != nil {
			return nil, e
		}
		out.Set(f.key, s)
	}
	if kind == "todo_create" {
		if e = optionalString(out, source, "description", 4000, "automation_todo_description_invalid", true); e != nil {
			return nil, e
		}
		if e = optionalList(out, source, "tags", 100, "automation_tags_invalid"); e != nil {
			return nil, e
		}
	}
	return out, nil
}
func normalizedRule(source, current *Object, now float64, path string) (*Object, error) {
	if !safe(now) || now < 0 {
		return nil, errors.New("automation_timestamp_invalid")
	}
	input := source
	if current != nil {
		input = current.Copy().Merge(source)
		for _, k := range []string{"enabled", "cooldownMs", "retentionDays"} {
			if source.Has(k) && source.Get(k) == nil {
				input.Set(k, current.Get(k))
			}
		}
	}
	name, e := bounded(input.Get("name"), 160, "automation_name_invalid", false)
	if e != nil {
		return nil, e
	}
	enabled := fallback(input.Get("enabled"), true)
	if _, ok := enabled.(bool); !ok {
		return nil, errors.New("automation_enabled_invalid")
	}
	authority, e := oneOf(input.Get("authority"), authorities, "automation_authority_invalid")
	if e != nil {
		return nil, e
	}
	var trigger, action *Object
	if current != nil && !source.Has("trigger") {
		trigger = obj(current.Get("trigger"))
	} else {
		trigger, e = normalizeTrigger(input.Get("trigger"), path)
		if e != nil {
			return nil, e
		}
	}
	if current != nil && !source.Has("action") {
		action = obj(current.Get("action"))
	} else {
		action, e = normalizeAction(input.Get("action"))
		if e != nil {
			return nil, e
		}
	}
	kind := text(action.Get("kind"))
	if authority == "observation" && kind != "record" {
		return nil, errors.New("automation_observation_action_invalid")
	}
	if authority != "observation" && kind == "record" {
		return nil, errors.New("automation_record_authority_invalid")
	}
	if authority == "recommendation" && kind != "notify" && kind != "ask_clara" {
		return nil, errors.New("automation_recommendation_action_invalid")
	}
	cooldown, e := requiredInt(fallback(input.Get("cooldownMs"), float64(0)), 0, 30*24*60*60000, "automation_cooldown_invalid")
	if e != nil {
		return nil, e
	}
	retention, e := requiredInt(fallback(input.Get("retentionDays"), float64(90)), 1, 3650, "automation_retention_invalid")
	if e != nil {
		return nil, e
	}
	creator := input.Get("createdBy")
	if current != nil {
		creator = current.Get("createdBy")
	}
	createdBy, e := bounded(fallback(creator, "user"), 200, "automation_created_by_invalid", false)
	if e != nil {
		return nil, e
	}
	return newObject("name", name, "enabled", enabled, "trigger", trigger, "action", action, "authority", authority, "cooldownMs", cooldown, "retentionDays", retention, "createdBy", createdBy), nil
}
func sortRuns(rows []*Object) {
	sort.SliceStable(rows, func(i, k int) bool {
		a, b := rows[i], rows[k]
		if num(a.Get("createdAt")) != num(b.Get("createdAt")) {
			return num(a.Get("createdAt")) > num(b.Get("createdAt"))
		}
		return text(a.Get("id")) > text(b.Get("id"))
	})
}
