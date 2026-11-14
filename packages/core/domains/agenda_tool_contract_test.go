package domains

import (
	"context"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func agendaToolResult(t *testing.T, h *Handler, name string, args *j.Object) *j.Object {
	t.Helper()
	reply := invokeUntilCompleted(t, h, t.Context(), "user-1", name, args, j.New("callId", uuid()))
	if reply.Has("error") {
		t.Fatal(name, string(j.Encode(reply)))
	}
	return objectValue(reply.Get("result"))
}

func TestEventToolKeepsStructuredDateAndRecurrenceSchemas(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	reply := h.toolRegistry(j.New("op", "definition", "name", "event_item_add"))
	properties := toolProperties(objectValue(reply.Get("result")))
	at := objectValue(objectValue(values(objectValue(properties.Get("at")).Get("anyOf"))[0]).Get("properties"))
	rule := objectValue(objectValue(values(objectValue(properties.Get("recurrence")).Get("anyOf"))[0]).Get("properties"))
	if reply.Has("error") || !j.DeepEqual(objectValue(at.Get("year")).Without("description"), j.New("type", "integer", "minimum", float64(1), "maximum", float64(9999))) || !j.DeepEqual(objectValue(at.Get("month")).Without("description"), j.New("type", "integer", "minimum", float64(1), "maximum", float64(12))) || !j.DeepEqual(objectValue(rule.Get("frequency")).Get("enum"), []any{"yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"}) {
		t.Fatal("structured calendar tool schema changed", string(j.Encode(reply)))
	}
	byDay := objectValue(objectValue(objectValue(rule.Get("byDay")).Get("items")).Get("properties"))
	if objectValue(byDay.Get("nthOfPeriod")).Get("type") != "integer" {
		t.Fatal("nth weekday recurrence no longer described", string(j.Encode(byDay)))
	}
}

func TestEventToolsKeepOccurrenceEditsPagesAndCalendarInputRepresentations(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	at := func(day int) *j.Object { return j.New("year", 2026, "month", 1, "day", day, "hour", 9) }
	start := float64(time.Date(2026, 1, 3, 7, 0, 0, 0, time.UTC).UnixMilli())
	created := agendaToolResult(t, h, "event_item_add", j.New("title", "Series", "at", at(1), "recurrence", j.New("frequency", "daily", "count", 3), "additional_dates", []any{at(5)}, "excluded_dates", []any{at(2)}, "exceptions", []any{j.New("original_start", start, "replacement", j.New("title", "Moved", "at", at(4), "duration", "PT1H", "all_day", false))}, "metadata", j.New("original", "007")))
	item := objectValue(objectValue(created.Get("data")).Get("item"))
	if created.Get("ok") != true || contextNumber(item.Get("id")) != 1 || item.Get("duration") != "PT0S" || !j.DeepEqual(item.Get("metadata"), j.New("original", "007")) || len(values(item.Get("exceptions"))) != 1 {
		t.Fatal("event model projection changed", string(j.Encode(created)))
	}
	titles := []any{}
	cursor := any(nil)
	for {
		args := j.New("from", at(1), "to", at(6), "limit", 1)
		if cursor != nil {
			args.Set("cursor", cursor)
		}
		page := agendaToolResult(t, h, "event_query", args)
		data := objectValue(page.Get("data"))
		for _, row := range values(data.Get("occurrences")) {
			titles = append(titles, objectValue(row).Get("title"))
		}
		cursor = data.Get("next_cursor")
		if cursor == nil {
			break
		}
		if len(titles) > 3 {
			t.Fatal("event continuation repeated an occurrence")
		}
	}
	if !j.DeepEqual(titles, []any{"Series", "Moved", "Series"}) {
		t.Fatal("event exceptions/inclusion/exclusion paging changed", titles)
	}
	agendaToolResult(t, h, "event_item_change", j.New("id", "1", "title", "Restored", "exceptions", []any{}, "additional_dates", []any{}, "excluded_dates", []any{}))
	query := agendaToolResult(t, h, "event_query", j.New("query", "Restored"))
	if len(values(objectValue(query.Get("data")).Get("items"))) != 1 {
		t.Fatal("text query required a date range", string(j.Encode(query)))
	}
	shown := agendaToolResult(t, h, "event_item_show", j.New("id", "1"))
	if objectValue(objectValue(shown.Get("data")).Get("item")).Get("title") != "Restored" {
		t.Fatal("event change/show disagreed", string(j.Encode(shown)))
	}
	agendaToolResult(t, h, "event_item_remove", j.New("id", "1"))
	added := agendaToolResult(t, h, "event_item_add", j.New("title", "Cook", "at", "2026-01-01 09:00", "recurrence", j.New("frequency", "weekly", "byDay", []any{j.New("day", "mo")}), "inclusion_rules", []any{j.New("frequency", "monthly", "byDay", []any{j.New("day", "fr", "nthOfPeriod", 1)})}, "additional_dates", []any{"31/01/2026 09:00"}))
	if added.Get("ok") != true {
		t.Fatal(string(j.Encode(added)))
	}
	page := agendaToolResult(t, h, "event_query", j.New("from", "2026-01-01", "to", "2026-01-31"))
	days := []any{}
	for _, row := range values(objectValue(page.Get("data")).Get("occurrences")) {
		days = append(days, objectValue(objectValue(row).Get("at")).Get("day"))
	}
	if !j.DeepEqual(days, []any{float64(2), float64(5), float64(12), float64(19), float64(26), float64(31)}) {
		t.Fatal("equivalent dates/inclusion rules changed", days)
	}
}

func TestTodoToolsKeepNormalizationDependenciesResetAndPublicProjection(t *testing.T) {
	h := taskApplication(t, t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	agendaToolResult(t, h, "todo_add", j.New("title", "Prerequisite", "tags", []any{"match", "match"}))
	added := agendaToolResult(t, h, "todo_add", j.New("title", "Follow up", "priority", " HIGH ", "dependency_ids", `["1"]`, "due_at", `{"year":"2026","month":"10","day":"6"}`, "metadata", j.New("id", "007", "done", "False"), "tags", []any{"match"}))
	item := objectValue(objectValue(added.Get("data")).Get("item"))
	if added.Get("ok") != true || item.Get("priority") != "high" || !j.DeepEqual(item.Get("dependency_ids"), []any{float64(1)}) || !j.DeepEqual(item.Get("metadata"), j.New("id", "007", "done", "False")) || objectValue(item.Get("due_at")).Get("timeZone") != "Europe/Athens" || item.Has("dependentIds") || item.Has("successorId") {
		t.Fatal("todo normalization or public shape changed", string(j.Encode(added)))
	}
	for _, args := range []*j.Object{j.New("id", "2", "done", "yes"), j.New("id", "1oops", "done", true), j.New("id", "1", "done", "maybe")} {
		if reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "todo_complete", args, j.New("callId", uuid())); !reply.Has("error") {
			t.Fatal("invalid/blocked completion accepted", string(j.Encode(reply)))
		}
	}
	for _, done := range []string{"True", "False", "True"} {
		result := agendaToolResult(t, h, "todo_complete", j.New("id", "1", "done", done))
		row := objectValue(objectValue(result.Get("data")).Get("item"))
		if row.Get("done") != (done == "True") || done == "False" && row.Get("completed_at") != nil {
			t.Fatal("equivalent boolean/reopen changed", string(j.Encode(result)))
		}
	}
	agendaToolResult(t, h, "todo_complete", j.New("id", "2"))
	reset := agendaToolResult(t, h, "todo_change", j.New("id", "2", "priority", nil, "done", nil, "archived", nil, "due_at", nil))
	row := objectValue(objectValue(reset.Get("data")).Get("item"))
	if row.Get("priority") != "normal" || row.Get("done") != false || row.Get("archived_at") != nil || row.Get("due_at") != nil {
		t.Fatal("explicit reset semantics changed", string(j.Encode(reset)))
	}
	agendaToolResult(t, h, "todo_complete", j.New("id", 1, "done", false))
	page := agendaToolResult(t, h, "todo_query", j.New("query", "match", "limit", 1))
	data := objectValue(page.Get("data"))
	items := values(data.Get("items"))
	if len(items) != 1 || contextNumber(objectValue(items[0]).Get("id")) != 1 || data.Get("next_cursor") == nil {
		t.Fatal("todo first continuation lost", string(j.Encode(page)))
	}
	page = agendaToolResult(t, h, "todo_query", j.New("query", "match", "limit", 1, "cursor", data.Get("next_cursor")))
	data = objectValue(page.Get("data"))
	if rows := values(data.Get("items")); len(rows) != 1 || contextNumber(objectValue(rows[0]).Get("id")) != 2 || data.Get("next_cursor") != nil {
		t.Fatal("todo continuation repeated/lost rows", string(j.Encode(page)))
	}
	for _, args := range []*j.Object{j.New("id", 1, "dependency_ids", []any{2}), j.New("id", 2, "dependency_ids", []any{2})} {
		if reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "todo_change", args, j.New("callId", uuid())); !reply.Has("error") {
			t.Fatal("cyclic dependency accepted", string(j.Encode(reply)))
		}
	}
	agendaToolResult(t, h, "todo_remove", j.New("id", 1))
	shown := agendaToolResult(t, h, "todo_show", j.New("id", 2))
	if len(values(objectValue(objectValue(shown.Get("data")).Get("item")).Get("dependency_ids"))) != 0 {
		t.Fatal("deleted blocker retained", string(j.Encode(shown)))
	}
	missing := agendaToolResult(t, h, "todo_show", j.New("id", 1))
	if missing.Get("ok") != false || objectValue(missing.Get("data")).Get("found") != false {
		t.Fatal("deleted todo fabricated", string(j.Encode(missing)))
	}
	for _, args := range []*j.Object{j.New("title", "Bad", "priority", "huge"), j.New("title", "Bad", "due_at", j.New("year", 2026, "month", 2, "day", 30))} {
		if reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "todo_add", args, j.New("callId", uuid())); !reply.Has("error") || strings.TrimSpace(stringValue(reply.Get("error"))) == "" {
			t.Fatal("invalid todo admitted", string(j.Encode(reply)))
		}
	}
}

func TestTodoToolRecurrenceAndCancellationKeepAcceptedIdentity(t *testing.T) {
	h := taskApplication(t, t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if reply := h.InvokeTool(cancelled, "user-1", "todo_add", j.New("title", "Not admitted"), j.New("callId", "not-admitted")); !reply.Has("error") {
		t.Fatal("cancelled mutation admitted", string(j.Encode(reply)))
	}
	args := j.New("title", "Medication", "due_at", j.New("year", 2026, "month", 8, "day", 27, "hour", 9, "timeZone", "Europe/Athens"), "recurrence", j.New("frequency", "daily", "count", 2))
	accepted := invokeUntilCompleted(t, h, t.Context(), "user-1", "todo_add", args, j.New("callId", "accepted-recurrence"))
	if accepted.Has("error") || contextNumber(objectValue(objectValue(objectValue(accepted.Get("result")).Get("data")).Get("item")).Get("id")) != 1 {
		t.Fatal("cancelled mutation consumed identity or recurrence failed", string(j.Encode(accepted)))
	}
	h.Close()
	replacement := taskApplication(t, h.root, h.appRoot, "user-1", nil)
	t.Cleanup(replacement.Close)
	replayed := replacement.InvokeTool(cancelled, "user-1", "todo_add", j.New("title", "Must not repeat"), j.New("next", accepted.Get("next")))
	if replayed.Has("error") || !j.DeepEqual(replayed.Get("result"), accepted.Get("result")) {
		t.Fatal("cancellation discarded accepted local result", string(j.Encode(replayed)))
	}
	if missing := agendaToolResult(t, replacement, "todo_show", j.New("id", 2)); missing.Get("ok") != false {
		t.Fatal("accepted mutation replay created another item", string(j.Encode(missing)))
	}
	completed := agendaToolResult(t, replacement, "todo_complete", j.New("id", "1"))
	next := objectValue(objectValue(completed.Get("data")).Get("next_item"))
	if contextNumber(next.Get("id")) != 2 || contextNumber(next.Get("recurrence_parent_id")) != 1 || contextNumber(next.Get("recurrence_index")) != 1 || contextNumber(objectValue(next.Get("due_at")).Get("day")) != 28 || contextNumber(objectValue(next.Get("recurrence")).Get("count")) != 1 {
		t.Fatal("successor model contract changed", string(j.Encode(completed)))
	}
	agendaToolResult(t, replacement, "todo_change", j.New("id", "2", "archived", true))
	for _, archived := range []string{"active", "archived"} {
		page := agendaToolResult(t, replacement, "todo_query", j.New("archived", archived, "done", false))
		rows := values(objectValue(page.Get("data")).Get("items"))
		if archived == "active" && len(rows) != 0 || archived == "archived" && (len(rows) != 1 || objectValue(rows[0]).Get("archived_at") == nil) {
			t.Fatal("successor archive projection changed", archived, string(j.Encode(page)))
		}
	}
}
