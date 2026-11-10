package domains

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Assertions transferred from the pinned TS automation API contract. These
// exercise public routing and retained writes with no Node callback available.
func automationHTTPFixture(t *testing.T, h *Handler) func(string, string, string, any, int) *j.Object {
	t.Helper()
	return func(user, method, path string, input any, status int) *j.Object {
		t.Helper()
		data := ""
		if input != nil {
			data = string(j.Encode(input))
		}
		r := httptest.NewRequest(method, path, strings.NewReader(data))
		w := httptest.NewRecorder()
		if !h.Serve(w, r, user, false) {
			t.Fatal("automation route fell through to Node", method, path)
		}
		if w.Code != status {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err, w.Body)
		}
		return objectValue(value)
	}
}

func TestNativeAutomationHTTPPredecessorCRUDHistoryAndProfileIsolation(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	call := automationHTTPFixture(t, h)
	created := call("user-1", "POST", "/api/automations", j.New("name", "Evening review", "trigger", j.New("kind", "time", "at", j.New("year", 2026, "month", 8, "day", 28, "hour", 21, "timeZone", "Europe/Athens")), "action", j.New("kind", "notify", "title", "Review", "body", "Review the day."), "authority", "confirmation", "cooldown_minutes", 15), 201)
	id := j.String(created.Get("id"))
	path := "/api/automations/" + id
	listed := call("user-1", "GET", "/api/automations?q=review&archived=active", nil, 200)
	rows := values(listed.Get("automations"))
	if len(rows) != 1 || objectValue(rows[0]).Get("id") != id || listed.Get("timeZone") == nil || objectValue(objectValue(rows[0]).Get("trigger")).Get("kind") != "time" {
		t.Fatal("list lost predecessor fields", string(j.Encode(listed)))
	}
	if detail := call("user-1", "GET", path, nil, 200); detail.Get("id") != id || detail.Get("name") != "Evening review" || detail.Get("created_by") != "user:user-1:assistant" {
		t.Fatal("detail contract changed", string(j.Encode(detail)))
	}
	call("user-2", "GET", path, nil, 404)
	call("", "GET", "/api/automations", nil, 401)
	changed := call("user-1", "PATCH", path, j.New("expected_revision", 1, "enabled", false), 200)
	if changed.Get("revision") != float64(2) || changed.Get("enabled") != false {
		t.Fatal("update contract changed", string(j.Encode(changed)))
	}
	scope, err := h.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	begin := func(event string) *j.Object {
		t.Helper()
		value, err := h.automationNative(scope.Copy().Merge(j.New("op", "runBegin", "ruleId", id, "eventId", event, "payload", j.New("source", "scheduler"))))
		if err != nil {
			t.Fatal(err)
		}
		return objectValue(value)
	}
	if begin("time:disabled") != nil {
		t.Fatal("disabled rule admitted a run")
	}
	call("user-1", "PATCH", path, j.New("expected_revision", 2, "enabled", true), 200)
	run := objectValue(begin("time:2026-08-28T21:00").Get("run"))
	history := values(call("user-1", "GET", path+"/runs?limit=10", nil, 200).Get("runs"))
	if len(history) != 1 || objectValue(history[0]).Get("id") != run.Get("id") || objectValue(history[0]).Get("trigger_event_id") != "time:2026-08-28T21:00" {
		t.Fatal("history contract changed", string(j.Encode(history)))
	}
	archived := call("user-1", "DELETE", path+"?expected_revision=3", nil, 200)
	if archived.Get("revision") != float64(4) || !j.SafeInteger(archived.Get("archived_at")) {
		t.Fatal("archive contract changed", string(j.Encode(archived)))
	}
	restored := call("user-1", "POST", path+"/restore", j.New("expected_revision", 4), 200)
	if restored.Get("revision") != float64(5) || restored.Get("archived_at") != nil {
		t.Fatal("restore contract changed", string(j.Encode(restored)))
	}
	call("user-1", "PATCH", path, j.New("expected_revision", 1, "enabled", false), 409)
	call("user-1", "PATCH", path, j.New("id", id, "expected_revision", 5), 400)
	call("user-1", "DELETE", path, nil, 400)
	call("user-1", "GET", "/api/automations?archived=maybe", nil, 400)
	call("user-1", "GET", path+"/runs?limit=501", nil, 400)
	call("user-1", "GET", "/api/automations/runs?limit=0", nil, 400)
	call("user-1", "GET", "/api/automations/00000000-0000-4000-8000-000000000000", nil, 404)
	call("user-1", "POST", "/api/automations", j.New("name", "Broken", "trigger", j.New("kind", "unknown"), "action", j.New("kind", "record")), 400)
}

func TestNativeAutomationHTTPPredecessorApprovalDenialCancellationAndTrustedActor(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	call := automationHTTPFixture(t, h)
	scope, err := h.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	begin := func(rule *j.Object, event string) string {
		t.Helper()
		value, err := h.automationNative(scope.Copy().Merge(j.New("op", "runBegin", "ruleId", rule.Get("id"), "eventId", event, "payload", j.New())))
		if err != nil {
			t.Fatal(err)
		}
		return j.String(objectValue(objectValue(value).Get("run")).Get("id"))
	}
	rule := call("user-1", "POST", "/api/automations", j.New("name", "Prepare a message", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "todo_create", "title", "Follow up"), "authority", "confirmation"), 201)
	id := begin(rule, "chat:one")
	open := values(call("user-1", "GET", "/api/automations/runs?limit=10", nil, 200).Get("runs"))
	if len(open) != 1 || objectValue(open[0]).Get("id") != id || objectValue(open[0]).Get("rule_id") != rule.Get("id") || objectValue(open[0]).Get("status") != "pending_confirmation" {
		t.Fatal("open run contract changed", string(j.Encode(open)))
	}
	path := "/api/automations/runs/" + id
	call("user-2", "POST", path+"/approve", j.New(), 404)
	approved := call("user-1", "POST", path+"/approve", j.New(), 200)
	result := objectValue(approved.Get("result"))
	approval := objectValue(result.Get("approval"))
	if approved.Get("id") != id || approved.Get("status") != "executed" || approval.Get("by") != "user:user-1:web" || !j.SafeInteger(approval.Get("at")) || !j.SafeInteger(result.Get("todoId")) {
		t.Fatal("approval contract changed", string(j.Encode(approved)))
	}
	cancelled := call("user-1", "POST", "/api/automations/runs/"+begin(rule, "chat:cancel")+"/cancel", j.New(), 200)
	cancellation := objectValue(objectValue(cancelled.Get("result")).Get("cancellation"))
	if cancelled.Get("status") != "cancelled" || cancellation.Get("by") != "user:user-1:web" || !j.SafeInteger(cancellation.Get("at")) {
		t.Fatal("cancellation contract changed", string(j.Encode(cancelled)))
	}
	prepared := call("user-1", "POST", "/api/automations", j.New("name", "Draft a notice", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "notify", "title", "Draft", "body", "Review me"), "authority", "preparation"), 201)
	path = "/api/automations/runs/" + begin(prepared, "chat:two")
	denied := call("user-1", "POST", path+"/deny", j.New(), 200)
	denial := objectValue(objectValue(denied.Get("result")).Get("denial"))
	if denied.Get("status") != "denied" || denial.Get("by") != "user:user-1:web" || !j.SafeInteger(denial.Get("at")) {
		t.Fatal("denial contract changed", string(j.Encode(denied)))
	}
	call("user-1", "POST", path+"/approve", j.New(), 409)
	call("user-1", "POST", path+"/deny", j.New("actor", "automation"), 400)
}

func TestNativeAutomationHTTPRejectsMalformedBodiesBeforeOpeningAStore(t *testing.T) {
	for _, route := range []struct{ method, path string }{
		{"POST", "/api/automations"},
		{"PATCH", "/api/automations/11111111-1111-4111-8111-111111111111"},
		{"POST", "/api/automations/11111111-1111-4111-8111-111111111111/restore"},
		{"POST", "/api/automations/runs/11111111-1111-4111-8111-111111111111/approve"},
	} {
		t.Run(route.method+route.path, func(t *testing.T) {
			h, _ := nativeAutomationFixture(t)
			response := httptest.NewRecorder()
			h.Serve(response, httptest.NewRequest(route.method, route.path, strings.NewReader("null")), "user-1", false)
			if response.Code != 400 || !strings.Contains(response.Body.String(), "JSON body must be an object") {
				t.Fatal("malformed request lost its predecessor error", response.Code, response.Body)
			}
			if _, err := os.Stat(filepath.Join(h.root, "users/user-1/automations")); !os.IsNotExist(err) {
				t.Fatal("malformed request initialized an automation writer", err)
			}
		})
	}
}
