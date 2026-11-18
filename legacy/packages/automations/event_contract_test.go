package automations

import (
	events "github.com/aristath/go-automation-events"
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestProducerAndAutomationEventNormalizationAgree(t *testing.T) {
	for _, at := range []any{float64(3), "3", " 3.0 "} {
		event := newObject("id", "example", "kind", "todo", "occurredAt", at, "payload", newObject("id", "3"))
		normalized, err := normalizeEvent(event, false)
		if err != nil {
			t.Fatal(err)
		}
		receipt, err := events.New(map[string]any{"id": "example", "kind": "todo", "occurredAt": at, "payload": map[string]any{"id": "3"}}, "4", func(v any, n int, code string) (string, error) { return bounded(v, n, code, true) })
		if err != nil {
			t.Fatal(err)
		}
		if normalized.Get("occurredAt") != float64(3) || receipt["createdAt"] != float64(4) || obj(normalized.Get("payload")).Get("id") != "3" || event.Get("occurredAt") != at {
			t.Fatal(normalized, receipt)
		}
	}
	root := t.TempDir()
	e := NewEngine()
	defer e.Close()
	event := newObject("id", "example", "kind", "todo", "occurredAt", "3", "payload", newObject())
	if _, err := e.Run(newObject("op", "eventEnqueue", "directory", root, "now", "10", "createdAt", "4", "event", event)); err != nil {
		t.Fatal(err)
	}
	value, err := e.Run(newObject("op", "eventPending", "directory", root, "now", "10"))
	if err != nil {
		t.Fatal(err)
	}
	rows := arr(value)
	if len(rows) != 1 || obj(rows[0]).Get("createdAt") != float64(4) || obj(rows[0]).Get("nextAttemptAt") != float64(4) {
		t.Fatalf("timestamp was lost: %s", j.Encode(value))
	}
	if _, err = e.Run(newObject("op", "eventEnqueue", "directory", root, "now", 10, "createdAt", "unknown", "event", event)); err == nil {
		t.Fatal("unclear timestamp silently became zero")
	}
}
