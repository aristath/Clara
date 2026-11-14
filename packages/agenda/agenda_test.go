package agenda

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	calendar "github.com/aristath/go-calendar"
)

func TestOutboxDuplicateChecksUseNormalizedEventIDs(t *testing.T) {
	for _, domain := range []string{"events", "todos"} {
		t.Run(domain, func(t *testing.T) {
			engine := NewEngine("")
			attachTaskService(t, engine)
			run := engine.Events.Run
			if domain == "todos" {
				run = engine.Todos.Run
			}
			root := t.TempDir()
			call := func(op string, fields Object) (any, error) {
				q := Object{"directory": root, "op": op, "now": float64(1000)}
				for key, value := range fields {
					q[key] = value
				}
				return run(q)
			}
			event := Object{"id": "  event:123  ", "kind": "todo", "occurredAt": float64(1000), "payload": Object{}}
			q := Object{"event": event, "createdAt": float64(1000)}
			if added, err := call("enqueue", q); err != nil || added != true {
				t.Fatal("initial enqueue", added, err)
			}
			if added, err := call("enqueue", q); err != nil || added != false {
				t.Fatal("normalized duplicate was accepted as new", added, err)
			}
			event["payload"] = Object{"changed": true}
			if _, err := call("enqueue", q); err == nil || err.Error() != "automation_event_id_conflict" {
				t.Fatal("conflict was not rejected before publication", err)
			}
			if entries, err := os.ReadDir(filepath.Join(root, "operations")); err != nil || len(entries) != 0 {
				t.Fatal("conflict left a retrying operation", entries, err)
			}
			event["payload"] = Object{}
			if delivered, err := call("delivered", Object{"id": "event:123", "at": float64(2000)}); err != nil || delivered != true {
				t.Fatal("delivery", delivered, err)
			}
			if added, err := call("enqueue", q); err != nil || added != false {
				t.Fatal("delivered event was accepted again", added, err)
			}
			if pending, err := call("pending", Object{"at": float64(3000)}); err != nil || len(pending.([]any)) != 0 {
				t.Fatal("delivery state was lost", pending, err)
			}
		})
	}
}

func TestOutboxStringIDsSurviveDeliveryAndRestart(t *testing.T) {
	for _, domain := range []string{"events", "todos"} {
		t.Run(domain, func(t *testing.T) {
			engine := NewEngine("")
			attachTaskService(t, engine) // Outbox operations require no calculator process.
			root := t.TempDir()
			call := func(op string, fields Object) any {
				t.Helper()
				request := Object{"domain": domain, "directory": root, "op": op, "now": 1000}
				for key, value := range fields {
					request[key] = value
				}
				return dispatchValue(t, engine, request)
			}
			ids := []string{"123", "00123", "1e3", "calendar:123"}
			for _, id := range ids {
				request := Object{"event": Object{"id": id, "kind": "calendar", "occurredAt": 1000, "payload": Object{}}, "createdAt": 1000}
				if added := call("enqueue", request); added != true {
					t.Fatalf("enqueue %q: %v", id, added)
				}
				if added := call("enqueue", request); added != false {
					t.Fatalf("duplicate enqueue %q: %v", id, added)
				}
				if found := call("has", Object{"id": id}); found != true {
					t.Fatalf("enqueued ID %q cannot be found: %v", id, found)
				}
				if next := call("failed", Object{"id": id, "at": 1000, "error": "Retry me"}); next != float64(2000) {
					t.Fatalf("retry %q: %v", id, next)
				}
			}
			connection := engine.Todos.ConfigPath
			engine = NewEngine("")
			engine.Todos.ConfigPath = connection
			if pending := call("pending", Object{"at": 1999}).([]any); len(pending) != 0 {
				t.Fatalf("retry backoff lost across restart: %v", pending)
			}
			pending := call("pending", Object{"at": 2000}).([]any)
			if len(pending) != len(ids) {
				t.Fatalf("IDs collided or disappeared: %v", pending)
			}
			seen := map[string]bool{}
			for _, value := range pending {
				record := value.(map[string]any)
				id := record["event"].(map[string]any)["id"].(string)
				seen[id] = true
				if record["attempts"] != float64(1) || record["lastError"] != "Retry me" {
					t.Fatalf("retry state lost for %q: %v", id, record)
				}
			}
			for _, id := range ids {
				if !seen[id] {
					t.Fatalf("original ID %q was changed", id)
				}
				if delivered := call("delivered", Object{"id": id, "at": 2000}); delivered != true {
					t.Fatalf("delivery %q: %v", id, delivered)
				}
				if delivered := call("delivered", Object{"id": id, "at": 2000}); delivered != false {
					t.Fatalf("duplicate delivery %q: %v", id, delivered)
				}
			}
			connection = engine.Todos.ConfigPath
			engine = NewEngine("")
			engine.Todos.ConfigPath = connection
			if pending := call("pending", Object{"at": 3000}).([]any); len(pending) != 0 {
				t.Fatalf("delivered events became pending after restart: %v", pending)
			}
			if pruned := call("prune", Object{"at": 3000}); pruned != float64(len(ids)) {
				t.Fatalf("pruning receipts: %v", pruned)
			}
			for _, id := range ids {
				if found := call("has", Object{"id": id}); found != false {
					t.Fatalf("pruned ID %q still found: %v", id, found)
				}
			}
		})
	}
}

func TestNumericRecordIDsStillAcceptStrings(t *testing.T) {
	config, err := filepath.Abs("../../data/calendar.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, domain := range []string{"events", "todos"} {
		t.Run(domain, func(t *testing.T) {
			engine := NewEngine("")
			attachTaskService(t, engine)
			root := t.TempDir()
			call := func(op string, fields Object) any {
				t.Helper()
				request := Object{"domain": domain, "directory": root, "calendarConfig": config, "op": op}
				for key, value := range fields {
					request[key] = value
				}
				return dispatchValue(t, engine, request)
			}
			call("create", Object{"input": Object{"title": "Original", "at": "2026-11-04 09:00"}})
			for _, op := range []string{"get", "update"} {
				item := call(op, Object{"id": "1", "patch": Object{"title": "Updated"}}).(map[string]any)
				if item["id"] != float64(1) || (op == "update" && item["title"] != "Updated") {
					t.Fatalf("%s with numeric string: %v", op, item)
				}
			}
			if domain == "events" {
				if record := call("record", Object{"id": "1"}).(map[string]any); record["revision"] != float64(1) {
					t.Fatalf("record lookup lost revisions: %v", record)
				}
			} else if successor := call("successor", Object{"id": "1"}); successor != nil {
				t.Fatalf("non-recurring todo has successor: %v", successor)
			}
			if deleted := call("delete", Object{"id": "1"}); deleted != true {
				t.Fatalf("delete with numeric string: %v", deleted)
			}
			if item := call("get", Object{"id": "1"}); item != nil {
				t.Fatalf("deleted item still present: %v", item)
			}
			if domain == "events" && call("deletedAt", Object{"id": "1"}) == nil {
				t.Fatal("numeric string cannot find deletion timestamp")
			}
		})
	}
}

func dispatchValue(t *testing.T, engine *Engine, request Object) any {
	t.Helper()
	input, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	var reply Object
	if err = calendar.Decode(<-engine.Dispatch(input), &reply); err != nil {
		t.Fatal(err)
	}
	if reply["error"] != nil {
		t.Fatalf("%v: %v", request, reply["error"])
	}
	return reply["value"]
}
