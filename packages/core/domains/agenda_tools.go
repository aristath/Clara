package domains

import (
	"context"
	"fmt"
	"math"
	"path/filepath"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) agendaToolCall(ctx context.Context, input *j.Object) *j.Object {
	if err := h.observeAgenda(input.Get("agenda")); err != nil {
		return j.New("error", err.Error())
	}
	name := stringValue(input.Get("op"))

	domain := "events"
	if strings.HasPrefix(name, "todo_") {
		domain = "todos"
	}
	directory := stringValue(input.Get("directory"))
	if directory == "" {
		directory = filepath.Join(h.root, "shared", domain)
	}
	if reply := h.prepareAgenda(input, j.New("domain", domain, "directory", directory), !strings.HasSuffix(name, "_show") && !strings.HasSuffix(name, "_query")); reply != nil {
		return reply
	}
	if input.Get("prepareOnly") == true {
		return j.New("result", nil)
	}
	return h.calculation(ctx, func(ctx context.Context) (any, error) {
		args := objectValue(input.Get("args"))
		if args == nil {
			args = j.New()
		}

		run := func(op string, fields *j.Object) (any, error) {
			if fields == nil {
				fields = j.New()
			}
			fields.Set("directory", directory)
			fields.Set("handle", input.Get("handle"))
			if input.Has("now") {
				fields.Set("now", input.Get("now"))
			}
			return h.agendaRunContext(ctx, domain, op, fields)
		}
		if name == "event_query" {
			return h.eventQueryTool(ctx, args, input, directory, run)
		}
		if name == "todo_query" {
			return h.todoQueryTool(args, run)
		}
		var id any
		if name != "event_item_add" && name != "todo_add" {
			number, err := h.toolNumber(args, "id")
			if err != nil {
				return nil, err
			}
			n, ok := number.(float64)
			if !ok {
				return nil, fmt.Errorf("id must be a finite number")
			}
			if n < 1 || math.Trunc(n) != n || domain == "todos" && !j.SafeInteger(n) {
				return nil, fmt.Errorf("id must be a positive integer")
			}
			id = number
		}
		action := ""
		var item any
		var deleted bool
		var next any
		switch name {
		case "event_item_add", "todo_add", "event_item_change", "todo_change":
			patch := strings.HasSuffix(name, "change")
			fields, err := h.agendaToolInput(domain, args, patch)
			if err != nil {
				return nil, err
			}
			op, key := "create", "input"
			action = "added"
			if patch {
				op, key, action = "update", "patch", "changed"
			}
			item, err = run(op, j.New(key, fields, "id", id))
			if err != nil {
				return nil, err
			}
		case "event_item_show", "todo_show":
			var err error
			item, err = run("get", j.New("id", id))
			if err != nil {
				return nil, err
			}
			action = "shown"
		case "event_item_remove", "todo_remove":
			value, err := run("delete", j.New("id", id))
			if err != nil {
				return nil, err
			}
			deleted = value == true
			action = "removed"
		case "todo_complete":
			done := true
			if args.Has("done") {
				value, err := h.toolBoolean(args.Get("done"), "done")
				if err != nil {
					return nil, err
				}
				if value != nil {
					done = value == true
				}
			}
			var err error
			item, err = run("update", j.New("id", id, "patch", j.New("done", done)))
			if err != nil {
				return nil, err
			}
			action = "reopened"
			if done {
				action = "completed"
				if item != nil {
					next, err = run("successor", j.New("id", id))
					if err != nil {
						return nil, err
					}
				}
			}
		default:
			return nil, fmt.Errorf("Unknown agenda tool %q", name)
		}
		ok := item != nil || deleted
		data := j.New("id", id, "found", false)
		if item != nil {
			id = objectValue(item).Get("id")
			data = j.New("item", agendaPublicItem(domain, objectValue(item)))
		}
		if action == "removed" {
			data = j.New("id", id, "deleted", deleted)
		}
		if !ok {
			action = "not_found"
		}
		if name == "todo_complete" && item != nil {
			if next == nil {
				data.Set("next_item", nil)
			} else {
				data.Set("next_item", agendaPublicItem(domain, objectValue(next)))
			}
		}
		prefix := "event_item"
		if domain == "todos" {
			prefix = "todo_item"
		}
		text, err := h.llmString("tool_results."+prefix+"."+action, map[string]any{"id": id})
		return j.New("ok", ok, "text", text, "data", data), err
	})
}

func (h *Handler) toolBoolean(value any, field string) (any, error) {
	if value == nil {
		return nil, nil
	}
	normalized := j.Bool(value)
	if text, ok := normalized.(string); ok {
		switch strings.ToLower(j.Trim(text)) {
		case "on":
			normalized = true
		case "off":
			normalized = false
		}
	}
	if _, ok := normalized.(bool); ok {
		return normalized, nil
	}
	message, err := h.llmString("tool_errors.boolean_required", map[string]any{"field": field})
	if err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("%s", message)
}
func toolDate(value any, field string, optional bool) (any, error) {
	if value == nil && optional {
		return nil, nil
	}
	if _, ok := value.(string); ok {
		return value, nil
	}
	if objectValue(value) != nil {
		return value, nil
	}
	return nil, fmt.Errorf("%s must be date parts or a date string", field)
}
func toolObject(value any, field string, optional bool) (any, error) {
	if value == nil && optional {
		return nil, nil
	}
	if objectValue(value) != nil {
		return value, nil
	}
	return nil, fmt.Errorf("%s must be an object", field)
}

// Keep boundary validation in the predecessor's order. HTTP and tools accept
// different field spellings and optional values; native store policy is shared.
func (h *Handler) agendaToolInput(domain string, args *j.Object, patch bool) (*j.Object, error) {
	fields := []string{"title", "description", "priority", "tags", "dependency_ids", "due_at", "recurrence", "metadata"}
	if domain == "events" {
		fields = []string{"title", "description", "all_day", "metadata", "at", "duration", "recurrence", "schedule"}
		if patch {
			fields = append([]string{"schedule"}, fields[:len(fields)-1]...)
		}
	} else if patch {
		fields = []string{"title", "description", "done", "priority", "tags", "dependency_ids", "due_at", "recurrence", "archived", "metadata"}
	}
	input := j.New()
	for _, field := range fields {
		if field == "schedule" {
			schedule, err := eventToolSchedule(args)
			if err != nil {
				return nil, err
			}
			input.Merge(schedule)
			continue
		}
		if !args.Has(field) && (patch || field != "title" && field != "at") {
			continue
		}
		value := args.Get(field)
		key := field
		var err error
		switch field {
		case "title", "description":
			value, err = h.toolString(args, field, field == "title")
		case "metadata", "recurrence":
			value, err = toolObject(value, field, true)
			if value == nil && field == "metadata" {
				value = j.New()
			}
		case "all_day", "done", "archived":
			value, err = h.toolBoolean(value, field)
			if field == "all_day" {
				key = "allDay"
			}
		case "at", "due_at":
			value, err = toolDate(value, field, field == "due_at")
			if field == "due_at" {
				key = "dueAt"
			}
		case "duration":
			if value != nil {
				value, err = h.toolString(args, field, false)
			}
		case "priority":
			if value != nil && value != "low" && value != "normal" && value != "high" && value != "urgent" {
				err = fmt.Errorf("priority must be one of low, normal, high, urgent")
			}
		case "tags":
			if value == nil {
				value = []any{}
			} else if _, ok := value.([]any); !ok {
				err = fmt.Errorf("tags must be an array of strings")
			}
		case "dependency_ids":
			key = "dependencyIds"
			ids := []any{}
			if value != nil {
				rows, ok := value.([]any)
				if !ok {
					return nil, fmt.Errorf("dependency_ids must be an array of positive integer ids")
				}
				seen := map[float64]bool{}
				for _, entry := range rows {
					n, ok := entry.(float64)
					if !ok || math.Trunc(n) != n || n < 1 {
						return nil, fmt.Errorf("dependency_ids must be an array of positive integer ids")
					}
					if !seen[n] {
						ids = append(ids, n)
						seen[n] = true
					}
				}
			}
			value = ids
		}
		if err != nil {
			return nil, err
		}
		input.Set(key, value)
	}
	return input, nil
}
func eventToolSchedule(args *j.Object) (*j.Object, error) {
	result := j.New()
	for snake, camel := range map[string]string{"inclusion_rules": "inclusionRules", "additional_dates": "additionalDates", "excluded_dates": "excludedDates", "exclusion_rules": "exclusionRules"} {
		if args.Has(snake) {
			result.Set(camel, args.Get(snake))
		}
	}
	if !args.Has("exceptions") {
		return result, nil
	}
	rows, ok := args.Get("exceptions").([]any)
	if !ok {
		return nil, fmt.Errorf("exceptions must be an array")
	}
	exceptions := []any{}
	for _, value := range rows {
		_, err := toolObject(value, "exception", false)
		if err != nil {
			return nil, err
		}
		row := objectValue(value)
		var replacement any
		if row.Get("replacement") != nil {
			_, err := toolObject(row.Get("replacement"), "replacement", false)
			if err != nil {
				return nil, err
			}
			source := objectValue(row.Get("replacement"))
			translated := j.New()
			for _, key := range []string{"title", "description", "at", "duration", "metadata"} {
				if source.Has(key) {
					translated.Set(key, source.Get(key))
				}
			}
			if source.Has("all_day") {
				translated.Set("allDay", source.Get("all_day"))
			}
			replacement = translated
		}
		exceptions = append(exceptions, j.New("originalStart", row.Get("original_start"), "replacement", replacement))
	}
	result.Set("exceptions", exceptions)
	return result, nil
}

func agendaPublicItem(domain string, item *j.Object) *j.Object {
	result := j.New()
	common := []string{"id", "title", "description", "metadata", "recurrence"}
	for _, field := range common {
		result.Set(field, item.Get(field))
	}
	if domain == "events" {
		for _, field := range []string{"at", "duration"} {
			result.Set(field, item.Get(field))
		}
		result.Set("all_day", item.Get("allDay"))
		for snake, camel := range map[string]string{"inclusion_rules": "inclusionRules", "additional_dates": "additionalDates", "excluded_dates": "excludedDates", "exclusion_rules": "exclusionRules"} {
			value := item.Get(camel)
			if value == nil {
				value = []any{}
			}
			result.Set(snake, value)
		}
		exceptions := []any{}
		for _, value := range values(item.Get("exceptions")) {
			row := objectValue(value)
			var replacement any
			if source := objectValue(row.Get("replacement")); source != nil {
				replacement = j.New("title", source.Get("title"), "description", source.Get("description"), "at", source.Get("at"), "duration", source.Get("duration"), "metadata", source.Get("metadata"), "all_day", source.Get("allDay"))
			}
			exceptions = append(exceptions, j.New("original_start", row.Get("originalStart"), "replacement", replacement))
		}
		result.Set("exceptions", exceptions)
	} else {
		for _, field := range []string{"done", "priority", "tags"} {
			result.Set(field, item.Get(field))
		}
		for snake, camel := range map[string]string{"dependency_ids": "dependencyIds", "due_at": "dueAt", "sort_order": "sortOrder", "created_at": "createdAt", "updated_at": "updatedAt", "completed_at": "completedAt", "archived_at": "archivedAt", "recurrence_series_id": "recurrenceSeriesId", "recurrence_parent_id": "recurrenceParentId", "recurrence_index": "recurrenceIndex"} {
			result.Set(snake, item.Get(camel))
		}
	}
	return result
}
func agendaPublicOccurrence(row *j.Object) *j.Object {
	result := j.New()
	for _, field := range []string{"title", "description", "metadata", "at", "duration", "recurrence", "recurring"} {
		if row.Has(field) {
			result.Set(field, row.Get(field))
		}
	}
	for snake, camel := range map[string]string{"item_id": "itemId", "all_day": "allDay", "start_epoch_ms": "startEpochMs", "end_epoch_ms": "endEpochMs", "original_start_epoch_ms": "originalStartEpochMs"} {
		if row.Has(camel) {
			result.Set(snake, row.Get(camel))
		}
	}
	return result
}
func formatEvent(row *j.Object, occurrence bool) string {
	id, recurring := row.Get("id"), truthy(row.Get("recurrence"))
	if occurrence {
		id, recurring = row.Get("itemId"), row.Get("recurring") == true
	}
	duration := ""
	if row.Get("duration") != "PT0S" {
		duration = " + " + stringValue(row.Get("duration"))
	}
	recurrence := ""
	if recurring {
		recurrence = " recurring"
	}
	return fmt.Sprintf("- [%s] %s%s: %s%s", j.String(id), j.Encode(row.Get("at")), duration, stringValue(row.Get("title")), recurrence)
}
func (h *Handler) eventQueryTool(ctx context.Context, args, input *j.Object, directory string, run func(string, *j.Object) (any, error)) (any, error) {
	query, err := h.toolString(args, "query", false)
	if err != nil {
		return nil, err
	}
	query = j.Trim(query)
	from, to := args.Has("from"), args.Has("to")
	if (from || to) && !(from && to) {
		return nil, fmt.Errorf("event_query requires both from and to for range queries")
	}
	if query == "" && !from {
		return nil, fmt.Errorf("event_query requires query or a from/to range")
	}
	items, occurrences, warnings := []any{}, []any{}, []any{}
	truncated := false
	var cursor any
	if !from {
		value, err := run("queryResult", j.New("options", j.New("query", query)))
		if err != nil {
			return nil, err
		}
		result := objectValue(value)
		items, warnings = values(result.Get("items")), values(result.Get("warnings"))
	} else {
		start, err := toolDate(args.Get("from"), "from", false)
		if err != nil {
			return nil, err
		}
		end, err := toolDate(args.Get("to"), "to", false)
		if err != nil {
			return nil, err
		}
		limit, err := h.toolNumber(args, "limit")
		if err != nil {
			return nil, err
		}
		next, err := h.toolString(args, "cursor", false)
		if err != nil {
			return nil, err
		}
		fields := j.New("eventsDirectory", directory, "eventHandle", input.Get("handle"), "query", query, "from", start, "to", end, "limit", limit, "cursor", next)
		if input.Has("now") {
			fields.Set("now", input.Get("now"))
		}
		value, err := h.agendaCalendar(ctx, "occurrences", fields)
		if err != nil {
			return nil, err
		}
		result := objectValue(value)
		occurrences, warnings, truncated, cursor = values(result.Get("occurrences")), values(result.Get("warnings")), result.Get("truncated") == true, result.Get("nextCursor")
	}
	lines := []string{}
	publicItems, publicOccurrences := []any{}, []any{}
	for _, warning := range warnings {
		lines = append(lines, "Warning: "+j.String(warning))
	}
	for _, value := range items {
		row := objectValue(value)
		lines = append(lines, formatEvent(row, false))
		publicItems = append(publicItems, agendaPublicItem("events", row))
	}
	for _, value := range occurrences {
		row := objectValue(value)
		lines = append(lines, formatEvent(row, true))
		publicOccurrences = append(publicOccurrences, agendaPublicOccurrence(row))
	}
	text := strings.Join(lines, "\n")
	if text == "" {
		text = "(none)"
	}
	text, err = h.llmString("tool_results.event_query.results", map[string]any{"item_count": len(items), "occurrence_count": len(occurrences), "results": text})
	data := j.New("next_cursor", cursor, "items", publicItems, "occurrences", publicOccurrences)
	if len(warnings) > 0 {
		data.Set("warnings", warnings)
	}
	if truncated {
		data.Set("truncated", true)
	}
	return j.New("ok", true, "text", text, "data", data), err
}
func (h *Handler) todoQueryTool(args *j.Object, run func(string, *j.Object) (any, error)) (any, error) {
	query, err := h.toolString(args, "query", false)
	if err != nil {
		return nil, err
	}
	done, err := h.toolBoolean(args.Get("done"), "done")
	if err != nil {
		return nil, err
	}
	var archived any = false
	switch args.Get("archived") {
	case nil, "active":
	case "archived":
		archived = true
	case "all":
		archived = "all"
	default:
		return nil, fmt.Errorf("archived must be active, archived, or all")
	}
	limit, err := h.toolNumber(args, "limit")
	if err != nil {
		return nil, err
	}
	cursor, err := h.toolString(args, "cursor", false)
	if err != nil {
		return nil, err
	}
	options := j.New("query", j.Trim(query), "archived", archived, "limit", limit, "cursor", cursor)
	if done != nil {
		options.Set("done", done)
	}
	value, err := run("page", j.New("options", options))
	if err != nil {
		return nil, err
	}
	page := objectValue(value)
	items := values(page.Get("items"))
	public := []any{}
	lines := []string{}
	for _, value := range items {
		item := objectValue(value)
		public = append(public, agendaPublicItem("todos", item))
		check := " "
		if item.Get("done") == true {
			check = "x"
		}
		due := ""
		if truthy(item.Get("dueAt")) {
			due = " (due " + string(j.Encode(item.Get("dueAt"))) + ")"
		}
		priority := ""
		if item.Get("priority") != "normal" {
			priority = " [" + stringValue(item.Get("priority")) + "]"
		}
		dependencies := []string{}
		for _, id := range values(item.Get("dependencyIds")) {
			dependencies = append(dependencies, "#"+j.String(id))
		}
		dependency := ""
		if len(dependencies) > 0 {
			dependency = " depends on " + strings.Join(dependencies, ", ")
		}
		lines = append(lines, fmt.Sprintf("- [%s] [%s] %s%s%s%s", check, j.String(item.Get("id")), stringValue(item.Get("title")), priority, due, dependency))
	}
	results := strings.Join(lines, "\n")
	if results == "" {
		results = "(none)"
	}
	text, err := h.llmString("tool_results.todo_query.results", map[string]any{"count": len(items), "results": results})
	return j.New("ok", true, "text", text, "data", j.New("items", public, "next_cursor", page.Get("nextCursor"), "warnings", page.Get("warnings"))), err
}
