package automations

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"sort"
	"strings"
)

const templateSpace = `[\x{9}-\x{d}\x{20}\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]*`

var templateField = regexp.MustCompile(`\{\{` + templateSpace + `([A-Za-z0-9_.-]{1,100})` + templateSpace + `\}\}`)

func scalar(v any) bool {
	switch v.(type) {
	case string, float64, bool:
		return true
	}
	return false
}
func templateValue(path, name string, event *Object) (string, bool) {
	if path == "rule.name" {
		return name, true
	}
	if path == "event.occurredAt" {
		return jsText(event.Get("occurredAt")), true
	}
	path = strings.TrimPrefix(path, "event.")
	var current any = event.Get("payload")
	for _, key := range strings.Split(path, ".") {
		o := obj(current)
		if o == nil || !o.Has(key) {
			return "", false
		}
		current = o.Get(key)
	}
	if scalar(current) {
		return jsText(current), true
	}
	if current == nil {
		return "", true
	}
	if a, ok := current.([]any); ok {
		r := []string{}
		for _, value := range a {
			if !scalar(value) {
				return "", false
			}
			r = append(r, jsText(value))
		}
		return strings.Join(r, ", "), true
	}
	return "", false
}
func render(template, name string, event *Object) string {
	return cut(templateField.ReplaceAllStringFunc(template, func(placeholder string) string {
		match := templateField.FindStringSubmatch(placeholder)
		if value, ok := templateValue(match[1], name, event); ok {
			return value
		}
		return placeholder
	}), 8000)
}
func matches(rule, event *Object) bool {
	trigger := obj(rule.Get("trigger"))
	if trigger.Get("kind") != event.Get("kind") {
		return false
	}
	if event.Get("targetRuleId") != nil && event.Get("targetRuleId") != rule.Get("id") {
		return false
	}
	payload := obj(event.Get("payload"))
	switch event.Get("kind") {
	case "time":
		return true
	case "calendar", "todo":
		if lower(text(payload.Get("event"))) != lower(text(trigger.Get("event"))) || num(trigger.Get("minutesBefore")) != num(payload.Get("minutesBefore")) {
			return false
		}
		if event.Get("kind") == "calendar" {
			query := trim(text(trigger.Get("query")))
			return query == "" || strings.Contains(lower(string(j.Encode(payload))), lower(query))
		}
		if trigger.Has("todoId") && trigger.Get("todoId") != payload.Get("todoId") {
			return false
		}
		tags := arr(trigger.Get("tags"))
		if len(tags) == 0 {
			return true
		}
		for _, tag := range tags {
			for _, actual := range arr(payload.Get("tags")) {
				if lower(text(tag)) == lower(text(actual)) {
					return true
				}
			}
		}
		return false
	default:
		list := arr(trigger.Get("eventTypes"))
		if len(list) == 0 {
			return true
		}
		v := payload.Get("eventType")
		if v == nil {
			v = payload.Get("type")
		}
		if _, ok := v.(string); !ok {
			return false
		}
		for _, candidate := range list {
			if lower(text(candidate)) == lower(text(v)) {
				return true
			}
		}
		return false
	}
}
func actionText(v any, code string) (string, error) {
	s, ok := v.(string)
	if !ok || trim(s) == "" {
		return "", errors.New(code)
	}
	return s, nil
}
func preview(run, event *Object) (*Object, error) {
	action := obj(run.Get("action"))
	kind := text(action.Get("kind"))
	out := newObject("kind", kind)
	name := text(run.Get("ruleName"))
	switch kind {
	case "notify", "todo_create":
		code := "automation_notification_title_invalid"
		if kind == "todo_create" {
			code = "automation_todo_title_invalid"
		}
		title, e := actionText(action.Get("title"), code)
		if e != nil {
			return nil, e
		}
		out.Set("title", render(title, name, event))
		if kind == "notify" {
			body, e := actionText(action.Get("body"), "automation_notification_body_invalid")
			if e != nil {
				return nil, e
			}
			out.Set("body", render(body, name, event))
		} else {
			if s := text(action.Get("description")); trim(s) != "" {
				out.Set("description", render(s, name, event))
			}
			if action.Has("tags") {
				tags, ok := action.Get("tags").([]any)
				if !ok {
					return nil, errors.New("automation_action_invalid")
				}
				for _, tag := range tags {
					if _, ok := tag.(string); !ok {
						return nil, errors.New("automation_action_invalid")
					}
				}
				out.Set("tags", tags)
			}
		}
	case "ask_clara":
		prompt, e := actionText(action.Get("prompt"), "automation_prompt_invalid")
		if e != nil {
			return nil, e
		}
		out.Set("prompt", prompt)
	default:
		return nil, errors.New("automation_action_invalid")
	}
	return out, nil
}
func previewText(p *Object) string {
	switch p.Get("kind") {
	case "notify":
		return cut(text(p.Get("title"))+": "+text(p.Get("body")), 1000)
	case "todo_create":
		return cut("Create todo “"+text(p.Get("title"))+"”", 1000)
	case "ask_clara":
		return cut("Ask Clara: "+text(p.Get("prompt")), 1000)
	}
	return "Review this action"
}
func storedPayload(event *Object, ruleID string) *Object {
	payload := obj(event.Get("payload")).Copy()
	lineage := append([]any{}, arr(event.Get("lineageRuleIds"))...)
	lineage = append(lineage, ruleID)
	payload.Set("__claraAutomationEvent", newObject("occurredAt", event.Get("occurredAt"), "targetRuleId", event.Get("targetRuleId"), "lineageRuleIds", lineage))
	return payload
}
func eventFromRun(run *Object) *Object {
	payload := obj(run.Get("triggerPayload")).Copy()
	metadata := obj(payload.Get("__claraAutomationEvent"))
	payload.Del("__claraAutomationEvent")
	event := newObject("id", run.Get("triggerEventId"), "kind", run.Get("triggerKind"), "occurredAt", run.Get("createdAt"), "payload", payload)
	if metadata != nil && safe(metadata.Get("occurredAt")) {
		event.Set("occurredAt", metadata.Get("occurredAt"))
		if target := text(metadata.Get("targetRuleId")); target != "" {
			event.Set("targetRuleId", target)
		}
		lineage := []any{}
		for _, value := range arr(metadata.Get("lineageRuleIds")) {
			if _, ok := value.(string); ok && len(lineage) < 8 {
				lineage = append(lineage, value)
			}
		}
		event.Set("lineageRuleIds", lineage)
	}
	return event
}
func (s *store) effectBegin(runID, kind string, now float64) (any, error) {
	id := string(j.Encode([]any{runID, kind}))
	saved, e := s.files.read("effects", id)
	if e != nil {
		return nil, e
	}
	if saved != nil && saved.Get("state") == "returned" {
		return newObject("returned", true, "value", saved.Get("value")), nil
	}
	if saved != nil && saved.Get("state") == "running" && kind == "clara-answer" {
		return nil, errors.New("automation_clara_answer_outcome_uncertain")
	}
	at := now
	if saved != nil && saved.Get("startedAt") != nil {
		at = num(saved.Get("startedAt"))
	}
	value := newObject("id", id, "runId", runID, "kind", kind, "state", "running", "value", nil, "startedAt", at)
	return newObject("returned", false, "startedAt", at), s.files.put("effects", id, value, []any{"value"})
}
func (s *store) effectReturn(q *Object) (any, error) {
	id := string(j.Encode([]any{q.Get("runId"), q.Get("kind")}))
	saved, err := s.files.read("effects", id)
	if err != nil {
		return nil, err
	}
	if saved.Get("state") == "returned" {
		before, _ := canonical(saved.Get("value"))
		after, _ := canonical(q.Get("value"))
		if before == after {
			return nil, nil
		}
		return nil, errors.New("automation_effect_result_conflict")
	}
	if saved == nil {
		run, err := s.files.read("runs", text(q.Get("runId")))
		if err != nil {
			return nil, err
		}
		if run != nil && run.Get("completedAt") != nil {
			return nil, nil
		}
	}
	value := newObject("id", id, "runId", q.Get("runId"), "kind", q.Get("kind"), "state", "returned", "value", q.Get("value"), "startedAt", q.Get("startedAt"))
	return nil, s.files.put("effects", id, value, []any{"value"})
}
func actionPlan(run, event *Object) (*Object, error) {
	p, e := preview(run, event)
	if e != nil {
		return nil, e
	}
	kind := text(p.Get("kind"))
	id := text(run.Get("id"))
	switch kind {
	case "notify":
		return newObject("kind", kind, "input", newObject("dedupeKey", "automation-action:"+id, "title", p.Get("title"), "body", p.Get("body"))), nil
	case "todo_create":
		lineage := event.Get("lineageRuleIds")
		if lineage == nil {
			lineage = []any{run.Get("ruleId")}
		}
		input := p.Without("kind")
		input.Set("metadata", newObject("source", "automation", "automationRuleId", run.Get("ruleId"), "automationRuleRevision", run.Get("ruleRevision"), "automationRunId", id, "automationEventId", run.Get("triggerEventId"), "automationLineage", lineage))
		return newObject("kind", kind, "input", input, "context", newObject("automationLineage", lineage)), nil
	case "ask_clara":
		return newObject("kind", kind, "input", newObject("prompt", p.Get("prompt"), "ruleName", run.Get("ruleName"), "event", event)), nil
	}
	return nil, errors.New("automation_action_not_core_executable")
}
func (s *store) deny(id, actor any, now float64) (any, error) {
	run, e := s.get("runs", id)
	if e != nil {
		return nil, e
	}
	if run == nil {
		return nil, errors.New("automation_run_not_found")
	}
	if run.Get("status") != "prepared" && run.Get("status") != "pending_confirmation" {
		return nil, errors.New("automation_run_not_deniable")
	}
	by, e := bounded(actor, 200, "automation_actor_invalid", true)
	if e != nil {
		return nil, e
	}
	return s.complete(run.Get("id"), "denied", newObject("denial", newObject("by", by, "at", now)), nil, now)
}
func (s *store) cancelReceipt(id, actor any, active bool, now float64) (any, error) {
	run, e := s.get("runs", id)
	if e != nil {
		return nil, e
	}
	if run == nil {
		return nil, errors.New("automation_run_not_found")
	}
	status := run.Get("status")
	if (status != "prepared" && status != "pending_confirmation" && status != "pending_execution") || active {
		return nil, errors.New("automation_run_not_cancellable")
	}
	by, e := bounded(actor, 200, "automation_actor_invalid", true)
	if e != nil {
		return nil, e
	}
	effectID := string(j.Encode([]any{run.Get("id"), "cancellation"}))
	saved, e := s.files.read("effects", effectID)
	if e != nil {
		return nil, e
	}
	if saved == nil {
		saved = newObject("actor", by, "at", now)
	}
	value := newObject("id", effectID, "runId", run.Get("id"), "kind", "cancellation").Merge(saved)
	if e = s.files.put("effects", effectID, value, nil); e != nil {
		return nil, e
	}
	return newObject("runId", run.Get("id"), "cancellation", newObject("by", saved.Get("actor"), "at", saved.Get("at"))), nil
}

func (s *store) evaluationPlan(input *Object) (*Object, error) {
	event, err := normalizeEvent(input, true)
	if err != nil {
		return nil, err
	}
	rules := []any{}
	if len(arr(event.Get("lineageRuleIds"))) >= 8 {
		return newObject("event", event, "rules", rules), nil
	}
	var candidates []*Object
	if event.Has("targetRuleId") {
		if err := s.files.completeInventory("rules"); err != nil {
			return nil, err
		}
		rule, err := s.get("rules", event.Get("targetRuleId"))
		if err != nil {
			return nil, err
		}
		if rule != nil {
			candidates = append(candidates, rule)
		}
	} else {
		candidates, err = s.listRules(false)
		if err != nil {
			return nil, err
		}
		sort.SliceStable(candidates, func(i, k int) bool { return text(candidates[i].Get("id")) < text(candidates[k].Get("id")) })
	}
	for _, rule := range candidates {
		if rule.Get("enabled") != true || rule.Get("archivedAt") != nil || !matches(rule, event) {
			continue
		}
		cycle := false
		for _, id := range arr(event.Get("lineageRuleIds")) {
			if id == rule.Get("id") {
				cycle = true
				break
			}
		}
		if !cycle {
			rules = append(rules, rule)
		}
	}
	return newObject("event", event, "rules", rules), nil
}
func (s *store) activityConsumer(eventType string) (bool, error) {
	rules, err := s.listRules(false)
	if err != nil {
		return false, err
	}
	for _, rule := range rules {
		if rule.Get("enabled") != true || obj(rule.Get("trigger")).Get("kind") != "clara" {
			continue
		}
		for _, candidate := range arr(obj(rule.Get("trigger")).Get("eventTypes")) {
			if value, ok := candidate.(string); ok && lower(value) == lower(eventType) {
				return true, nil
			}
		}
	}
	return false, nil
}

// Advancing a run decides authority and review content in Go. The host only
// invokes the selected asynchronous integration and saves its returned result.
func advancePlan(run, event *Object) (*Object, error) {
	switch run.Get("authority") {
	case "recommendation":
		return newObject("kind", "recommend"), nil
	case "preparation", "confirmation":
		action, err := preview(run, event)
		if err != nil {
			return nil, err
		}
		title := "Automation is prepared"
		if run.Get("authority") == "confirmation" {
			title = "Automation needs confirmation"
		}
		return newObject("kind", "review", "preview", action, "notification", newObject("dedupeKey", "automation-review:"+text(run.Get("id")), "title", title, "body", text(run.Get("ruleName"))+": "+previewText(action))), nil
	default:
		return newObject("kind", "execute"), nil
	}
}
