package domains

import (
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Remaining application assertions from tools/automations.test.ts, before its
// data adapter was retired. Expectations are explicit predecessor values.
func TestAutomationApplicationNormalizesNestedInputsAndProjectsImmutableHistory(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	scope, err := h.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	call := func(op string, args *j.Object) any {
		t.Helper()
		value, err := h.automationApplicationValue("user-1", j.New("op", op, "args", args, "scope", scope))
		if err != nil {
			t.Fatal(op, err)
		}
		return value
	}
	created := objectValue(call("add", j.New("name", "Daily check", "trigger", j.New("kind", "TIME", "at", j.New("year", "2026", "month", "10", "day", "6", "hour", "20", "timeZone", "Europe/Athens")), "action", j.New("kind", "NOTIFY", "title", "Check", "body", "Review today's plan."), "authority", "confirmation", "cooldown_minutes", 30, "retention_days", 365)))
	trigger := objectValue(created.Get("trigger"))
	at := objectValue(trigger.Get("at"))
	if trigger.Get("kind") != "time" || at.Get("year") != float64(2026) || at.Get("month") != float64(10) || at.Get("day") != float64(6) || at.Get("hour") != float64(20) || objectValue(created.Get("action")).Get("kind") != "notify" || created.Get("cooldown_minutes") != float64(30) || created.Get("retention_days") != float64(365) || created.Get("revision") != float64(1) || created.Get("archived_at") != nil {
		t.Fatal("nested normalization or public rule contract changed", string(j.Encode(created)))
	}
	if rows := values(call("query", j.New("query", "TODAY"))); len(rows) != 1 || objectValue(rows[0]).Get("id") != created.Get("id") {
		t.Fatal("query did not search action text without case sensitivity", string(j.Encode(rows)))
	}
	changed := objectValue(call("change", j.New("id", created.Get("id"), "expected_revision", "1", "trigger", j.New("kind", "calendar", "event", "CREATED", "query", "review"))))
	if !j.DeepEqual(changed.Get("trigger"), j.New("kind", "calendar", "event", "created", "query", "review")) || changed.Get("revision") != float64(2) {
		t.Fatal("nested patch normalization changed", string(j.Encode(changed)))
	}
	if _, err := h.automationApplicationValue("user-1", j.New("op", "change", "scope", scope, "args", j.New("id", created.Get("id"), "expected_revision", 1, "enabled", false))); err == nil || err.Error() != "automation_revision_conflict" {
		t.Fatal("stale revision did not conflict", err)
	}
	observed := objectValue(call("add", j.New("name", "Log completed chats", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.completed"}), "action", j.New("kind", "record"), "authority", "observation")))
	value, err := h.automationNative(scope.Copy().Merge(j.New("op", "runBegin", "ruleId", observed.Get("id"), "eventId", "chat:42", "payload", j.New("sessionId", "42"), "now", 1000)))
	if err != nil || objectValue(objectValue(value).Get("run")).Get("status") != "observed" {
		t.Fatal("observation admission changed", err, string(j.Encode(value)))
	}
	rows := values(call("history", j.New("id", observed.Get("id"), "limit", 1)))
	if len(rows) != 1 {
		t.Fatal("bounded history changed", string(j.Encode(rows)))
	}
	run := objectValue(rows[0])
	if run.Get("id") != objectValue(objectValue(value).Get("run")).Get("id") || run.Get("trigger_event_id") != "chat:42" || run.Get("trigger_kind") != "clara" || run.Get("authority") != "observation" || run.Get("status") != "observed" || run.Get("completed_at") != float64(1000) {
		t.Fatal("history projection changed", string(j.Encode(run)))
	}
	run.Set("status", "forged-client-change")
	if objectValue(values(call("history", j.New("id", observed.Get("id"), "limit", 1)))[0]).Get("status") != "observed" {
		t.Fatal("projected history mutated its native record")
	}
	if _, err := h.automationApplicationValue("user-1", j.New("op", "history", "scope", scope, "args", j.New("id", observed.Get("id"), "limit", 501))); err == nil || err.Error() != "automation_run_limit_invalid" {
		t.Fatal("history limit contract changed", err)
	}
}
