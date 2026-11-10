package automations

import (
	"context"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeActivityReplayKeepsOriginalPublicationMetadataAndUserScope(t *testing.T) {
	e := NewEngine()
	defer e.Close()
	scope := newObject("directory", t.TempDir(), "userId", "user-1", "calendarConfig", "../../data/calendar.json")
	original := newObject("seq", float64(4), "ts", "2026-11-10T05:00:00.000Z", "type", "chat.finished", "publicationId", "original-publication", "event", newObject("type", "chat.finished", "userId", "user-1", "text", "Original α🐾"))
	query := func(envelope *Object) any {
		t.Helper()
		value, err := e.executor.query(context.Background(), scope, "activityEnqueue", newObject("envelope", envelope), true)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	if query(original) != false {
		t.Fatal("activity without any consumer was persisted")
	}
	value, err := e.Run(scope.Copy().Merge(newObject("op", "ruleCreate", "input", newObject("name", "Observe", "enabled", false, "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "record"), "authority", "observation"))))
	if err != nil {
		t.Fatal(err)
	}
	rule := obj(value)
	if query(original) != false {
		t.Fatal("disabled consumer persisted activity")
	}
	if _, err := e.Run(scope.Copy().Merge(newObject("op", "ruleUpdate", "id", rule.Get("id"), "expectedRevision", float64(1), "patch", newObject("enabled", true)))); err != nil {
		t.Fatal(err)
	}
	if query(original) != true {
		t.Fatal("original activity was not published")
	}
	first, err := e.Run(scope.Copy().Merge(newObject("op", "filesRead", "kind", "events", "id", "clara:original-publication")))
	if err != nil {
		t.Fatal(err)
	}
	expected := newObject("id", "clara:original-publication", "kind", "clara", "occurredAt", float64(1794286800000), "payload", newObject("type", "chat.finished", "userId", "user-1", "text", "Original α🐾", "eventType", "chat.finished", "activitySeq", float64(4)))
	if !j.DeepEqual(obj(first).Get("event"), expected) {
		t.Fatal("activity lost predecessor envelope fields", string(j.Encode(first)))
	}
	if query(original.Copy().Merge(newObject("seq", float64(99), "ts", "2026-11-10T05:01:00.000Z", "event", newObject("userId", "user-1", "text", "Replacement")))) != false {
		t.Fatal("replacement metadata repeated the event")
	}
	after, err := e.Run(scope.Copy().Merge(newObject("op", "filesRead", "kind", "events", "id", "clara:original-publication")))
	if err != nil || !j.DeepEqual(first, after) {
		t.Fatal("replay changed originally accepted event", err)
	}
	if query(original.Copy().Merge(newObject("publicationId", "private-other", "event", newObject("userId", "user-2")))) != false {
		t.Fatal("private activity crossed user ownership")
	}
	if query(original.Copy().Merge(newObject("publicationId", "unrelated", "type", "unrelated.event"))) != false {
		t.Fatal("activity without a consumer was queued")
	}
}
