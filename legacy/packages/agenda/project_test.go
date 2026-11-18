package agenda

import (
	calendar "github.com/aristath/go-calendar"
	"reflect"
	"testing"
)

func TestProjectionRetainsIdentityAndTodoState(t *testing.T) {
	var row calendar.Occurrence
	if err := calendar.Decode([]byte(`{"itemId":4,"title":"Dentist","description":"Appointment","allDay":false,"at":{"year":2026,"month":8,"day":28,"hour":14},"seriesAt":{"year":2026,"month":8,"day":27,"hour":14},"endAt":{"year":2026,"month":8,"day":28,"hour":15},"duration":"PT1H","metadata":{"location":"Athens"},"recurrence":null,"recurring":false,"startEpochMs":1000,"endEpochMs":2000,"originalStartEpochMs":1000}`), &row); err != nil {
		t.Fatal(err)
	}
	event := obj(project([]calendar.Occurrence{row}, nil)[0])
	want := Object{"id": "event:4", "kind": "event", "sourceId": row.ItemID, "title": row.Title, "description": row.Description, "allDay": row.AllDay, "at": row.At, "seriesAt": row.SeriesAt, "endAt": row.EndAt, "duration": row.Duration, "metadata": row.Metadata, "recurrence": row.Recurrence, "recurring": false, "startEpochMs": row.Start, "endEpochMs": row.End, "originalStartEpochMs": row.OriginalStart, "isException": false, "done": false, "blocked": false, "priority": nil, "tags": []any{}}
	if !reflect.DeepEqual(event, want) {
		t.Fatalf("event projection: %v", event)
	}

	row.Kind = "todo"
	todo := Object{"id": float64(4), "done": false, "priority": "high", "tags": []any{"work"}, "dependencyIds": []any{float64(5)}}
	dependency := Object{"id": float64(5), "done": false}
	for _, done := range []bool{false, true} {
		dependency["done"] = done
		entry := obj(project([]calendar.Occurrence{row}, []any{todo, dependency})[0])
		if entry["id"] != "todo:4" || entry["kind"] != "todo" || entry["blocked"] != !done || entry["done"] != false || entry["priority"] != "high" || !reflect.DeepEqual(entry["tags"], todo["tags"]) {
			t.Fatal(entry)
		}
		if _, exists := entry["seriesAt"]; exists {
			t.Fatal("todo exposed event series")
		}
		if _, exists := entry["isException"]; exists {
			t.Fatal("todo exposed event exception")
		}
	}
	todo["done"] = true
	dependency["done"] = false
	if entry := obj(project([]calendar.Occurrence{row}, []any{todo, dependency})[0]); entry["done"] != true || entry["blocked"] != false {
		t.Fatal(entry)
	}

	row.Kind, row.Recurring, row.IsException = "", true, true
	moved := row
	moved.OriginalStart = 500
	entries := project([]calendar.Occurrence{row, moved}, nil)
	if obj(entries[0])["id"] != "event:4:1000" || obj(entries[1])["id"] != "event:4:500" || obj(entries[0])["isException"] != true || !reflect.DeepEqual(obj(entries[0])["seriesAt"], row.SeriesAt) {
		t.Fatal(entries)
	}
}
