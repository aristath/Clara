package domains

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type automationApplicationError struct{ detail *j.Object }

func (e automationApplicationError) Error() string { return stringValue(e.detail.Get("message")) }

// The caller carries its existing automation file handle and transaction frame.
// All operations reach the same agenda.Automations engine; no store is opened.
func (h *Handler) automationApplication(user string, input *j.Object) *j.Object {
	value, err := h.automationApplicationValue(user, input)
	if err != nil {
		if failure, ok := err.(automationApplicationError); ok {
			return j.New("error", failure.Error(), "code", failure.detail.Get("code"), "causes", failure.detail.Get("causes"))
		}
		return j.New("error", err.Error(), "code", "automation_domain")
	}
	if input.Get("toolResult") != true {
		return j.New("result", value)
	}
	op := stringValue(input.Get("op"))
	key, field, vars := "", "rule", map[string]any{}
	switch op {
	case "add", "change", "archive":
		rule := objectValue(value)
		vars["id"] = rule.Get("id")
		key = map[string]string{"add": "created", "change": "changed", "archive": "archived"}[op]
		if op == "archive" && rule.Get("archived_at") == nil {
			key = "restored"
		}
	case "query", "history":
		key = op
		field = "rules"
		if op == "history" {
			field = "runs"
		}
		vars["count"] = len(arrayValue(value))
	}
	text, err := h.llmString("tool_results.automation."+key, vars)
	if err != nil {
		return j.New("error", err.Error(), "code", "automation_domain")
	}
	return j.New("result", j.New("ok", true, "text", text, "data", j.New(field, value)))
}

func publicAutomationRule(rule *j.Object) *j.Object {
	out := j.New()
	for _, key := range []string{"id", "name", "enabled", "trigger", "action", "authority"} {
		out.Set(key, rule.Get(key))
	}
	cooldown, _ := rule.Get("cooldownMs").(float64)
	out.Set("cooldown_minutes", cooldown/60000)
	for _, pair := range [][2]string{{"retentionDays", "retention_days"}, {"createdBy", "created_by"}, {"createdAt", "created_at"}, {"updatedAt", "updated_at"}, {"revision", "revision"}, {"archivedAt", "archived_at"}, {"lastFiredAt", "last_fired_at"}} {
		out.Set(pair[1], rule.Get(pair[0]))
	}
	return out
}

func publicAutomationRun(run *j.Object) *j.Object {
	out := j.New()
	for _, pair := range [][2]string{{"id", "id"}, {"ruleId", "rule_id"}, {"ruleName", "rule_name"}, {"ruleRevision", "rule_revision"}, {"triggerEventId", "trigger_event_id"}, {"triggerKind", "trigger_kind"}, {"authority", "authority"}, {"status", "status"}, {"createdAt", "created_at"}, {"completedAt", "completed_at"}, {"result", "result"}, {"error", "error"}} {
		out.Set(pair[1], run.Get(pair[0]))
	}
	return out
}

func (h *Handler) automationApplicationValue(user string, input *j.Object) (any, error) {
	op := stringValue(input.Get("op"))
	if op == "public-run" {
		return publicAutomationRun(objectValue(input.Get("run"))), nil
	}
	args := objectValue(input.Get("args"))
	addFields := []string{"name", "trigger", "action", "authority", "enabled", "cooldown_minutes", "retention_days"}
	allowed := map[string][]string{
		"add": addFields, "change": append(slices.Clone(addFields), "id", "expected_revision"),
		"archive": {"id", "expected_revision", "restore"}, "query": {"query", "archived"},
		"history": {"id", "limit", "after_id"}, "open-runs": {"limit"}, "get": {"id"},
	}[op]
	if allowed == nil {
		return nil, fmt.Errorf("Unknown automation application operation: %s", op)
	}
	for _, key := range args.Keys() {
		if !slices.Contains(allowed, key) {
			return nil, fmt.Errorf("automation_field_invalid: %s", key)
		}
	}
	scope := objectValue(input.Get("scope"))
	if stringValue(scope.Get("directory")) == "" || stringValue(scope.Get("handle")) == "" {
		return nil, fmt.Errorf("Existing automation file scope is required")
	}
	run := func(op string, fields *j.Object) (any, error) {
		q := scope.Copy().Merge(fields)
		q.Set("domain", "automations")
		q.Set("op", op)
		q.Set("calendarConfig", filepath.Join(h.appRoot, "data/calendar.json"))
		q.Set("now", input.Get("now"))
		if q.Get("now") == nil {
			q.Set("now", time.Now().UnixMilli())
		}
		data := <-h.agenda.Dispatch(j.Encode(q))
		value, err := j.Decode(data)
		if err != nil {
			return nil, err
		}
		reply := objectValue(objectValue(value).Get("value"))
		if failure := objectValue(reply.Get("error")); failure != nil {
			return nil, automationApplicationError{failure}
		}
		return reply.Get("value"), nil
	}
	integer := func(field string) (float64, error) {
		value, err := h.toolNumber(args, field)
		if err != nil {
			return 0, err
		}
		number, ok := value.(float64)
		if !ok || !j.SafeInteger(number) || number < 1 {
			return 0, fmt.Errorf("%s_invalid", field)
		}
		return number, nil
	}
	id := ""
	if slices.Contains([]string{"get", "change", "archive", "history"}, op) {
		var err error
		id, err = h.toolString(args, "id", true)
		if err != nil {
			return nil, err
		}
	}
	if op == "query" {
		query, err := h.toolString(args, "query", false)
		if err != nil {
			return nil, err
		}
		archived := any(false)
		switch args.Get("archived") {
		case nil, "active":
		case "archived":
			archived = true
		case "all":
			archived = "all"
		default:
			return nil, fmt.Errorf("archived_invalid")
		}
		rows, err := run("ruleList", j.New("archived", archived))
		if err != nil {
			return nil, err
		}
		query = cases.Lower(language.Und).String(j.Trim(query))
		result := []any{}
		for _, value := range arrayValue(rows) {
			rule := objectValue(value)
			match := query == ""
			for _, text := range []string{stringValue(rule.Get("name")), string(j.Encode(rule.Get("trigger"))), string(j.Encode(rule.Get("action")))} {
				match = match || strings.Contains(cases.Lower(language.Und).String(text), query)
			}
			if match {
				result = append(result, publicAutomationRule(rule))
			}
		}
		return result, nil
	}
	if op == "history" || op == "open-runs" {
		limit := float64(50)
		if op == "open-runs" {
			limit = 100
		}
		if args.Has("limit") {
			var err error
			limit, err = integer("limit")
			if err != nil {
				return nil, err
			}
		}
		if op == "open-runs" && limit > 500 {
			return nil, fmt.Errorf("automation_run_limit_invalid")
		}
		fields, action := j.New("limit", limit), "runOpen"
		if op == "history" {
			action = "runList"
			fields.Set("ruleId", id)
			if args.Has("after_id") {
				after, err := h.toolString(args, "after_id", true)
				if err != nil {
					return nil, err
				}
				fields.Set("afterId", after)
			}
		}
		rows, err := run(action, fields)
		if err != nil {
			return nil, err
		}
		result := []any{}
		for _, value := range arrayValue(rows) {
			result = append(result, publicAutomationRun(objectValue(value)))
		}
		return result, nil
	}
	if op == "get" {
		value, err := run("ruleGet", j.New("id", id))
		if err != nil {
			return nil, err
		}
		if value == nil {
			return nil, fmt.Errorf("automation_not_found")
		}
		return publicAutomationRule(objectValue(value)), nil
	}
	var revision float64
	if op == "change" || op == "archive" {
		var err error
		revision, err = integer("expected_revision")
		if err != nil {
			return nil, err
		}
	}
	if op == "archive" {
		restore, err := h.toolBoolean(args.Get("restore"), "restore")
		if err != nil {
			return nil, err
		}
		action := "ruleArchive"
		if restore == true {
			action = "ruleRestore"
		}
		value, err := run(action, j.New("id", id, "expectedRevision", revision))
		if err != nil {
			return nil, err
		}
		return publicAutomationRule(objectValue(value)), nil
	}
	if op == "change" {
		value, err := run("ruleGet", j.New("id", id))
		if err != nil {
			return nil, err
		}
		if value == nil {
			return nil, fmt.Errorf("automation_not_found")
		}
	}
	fields, err := h.automationApplicationInput(user, args, op == "change")
	if err != nil {
		return nil, err
	}
	action, q := "ruleCreate", j.New("input", fields)
	if op == "change" {
		action, q = "ruleUpdate", j.New("id", id, "patch", fields, "expectedRevision", revision)
	}
	value, err := run(action, q)
	if err != nil {
		return nil, err
	}
	return publicAutomationRule(objectValue(value)), nil
}

func (h *Handler) automationApplicationInput(user string, args *j.Object, patch bool) (*j.Object, error) {
	out := j.New()
	entries, err := h.toolEntries()
	if err != nil {
		return nil, err
	}
	var schemas *j.Object
	for _, value := range entries {
		entry := objectValue(value)
		if entry.Get("name") == "automation_add" {
			schemas = toolProperties(objectValue(entry.Get("definition")))
			break
		}
	}
	if schemas == nil {
		return nil, fmt.Errorf("Automation input schema is unavailable")
	}
	for _, field := range []string{"name", "trigger", "action", "authority"} {
		if patch && !args.Has(field) {
			continue
		}
		if field == "trigger" || field == "action" {
			value, ok := args.Get(field).(*j.Object)
			if !ok {
				return nil, fmt.Errorf("%s_invalid", field)
			}
			out.Set(field, normalizeToolArguments(value, schemas.Get(field)))
		} else {
			value, err := h.toolString(args, field, true)
			if err != nil {
				return nil, err
			}
			if field == "authority" && !slices.Contains(arrayValue(objectValue(schemas.Get(field)).Get("enum")), any(value)) {
				return nil, fmt.Errorf("automation_authority_invalid")
			}
			out.Set(field, value)
		}
	}
	if !patch {
		out.Set("createdBy", "user:"+user+":assistant")
	}
	if args.Has("enabled") {
		value, err := h.toolBoolean(args.Get("enabled"), "enabled")
		if err != nil {
			return nil, err
		}
		out.Set("enabled", value)
	}
	for _, field := range []string{"cooldown_minutes", "retention_days"} {
		if !args.Has(field) {
			continue
		}
		value, err := h.toolNumber(args, field)
		if err != nil {
			return nil, err
		}
		n, ok := value.(float64)
		minimum := float64(1)
		if field == "cooldown_minutes" {
			minimum = 0
		}
		if !ok || !j.SafeInteger(n) || n < minimum || field == "cooldown_minutes" && n > 43200 {
			return nil, fmt.Errorf("%s_invalid", field)
		}
		if field == "cooldown_minutes" {
			out.Set("cooldownMs", n*60000)
		} else {
			out.Set("retentionDays", n)
		}
	}
	return out, nil
}
