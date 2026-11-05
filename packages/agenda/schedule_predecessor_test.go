package agenda

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSchedulePredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/schedule-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	calculator := filepath.Join(t.TempDir(), "calendar")
	build := exec.Command("go", "build", "-o", calculator, "./cmd/calendar")
	build.Dir = "../calendar"
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("Calendar build: %s %v", output, err)
	}
	for _, value := range fixture.(*j.Object).Get("cases").([]any) {
		row := value.(*j.Object)
		t.Run(text(row.Get("name")), func(t *testing.T) {
			e := NewEngine(calculator)
			defer e.Automations.Close()
			root, todoRoot, eventRoot := t.TempDir(), t.TempDir(), t.TempDir()
			config := "../../data/calendar.json"
			for _, value := range row.Get("rules").([]any) {
				if _, err := e.Automations.Run(j.New("directory", root, "op", "rulePut", "rule", value)); err != nil {
					t.Fatal(err)
				}
			}
			for _, domain := range []string{"todos", "events"} {
				for _, value := range row.Get(domain).([]any) {
					item := value.(*j.Object)
					input := Object{}
					fields := []string{"title", "description", "done", "archived", "priority", "sortOrder", "tags", "dependencyIds", "dueAt", "metadata"}
					directory, run := todoRoot, e.Todos.Run
					if domain == "events" {
						directory, run = eventRoot, e.Events.Run
						fields = []string{"title", "description", "allDay", "at", "duration", "recurrence", "metadata"}
					}
					for _, key := range fields {
						if item.Has(key) {
							var v any
							if err := j.Unmarshal(j.Encode(item.Get(key)), &v); err != nil {
								t.Fatal(err)
							}
							input[key] = v
						}
					}
					created, err := run(Object{"op": "create", "directory": directory, "input": input, "calendarConfig": config, "now": row.Get("now")})
					if err != nil {
						t.Fatal(err)
					}
					if obj(created)["id"] != item.Get("id") {
						t.Fatalf("Fixture identity changed: %v != %v", obj(created)["id"], item.Get("id"))
					}
				}
			}
			query := j.New("op", "schedule", "directory", root, "calendarConfig", config, "todosDirectory", todoRoot, "eventsDirectory", eventRoot)
			for _, key := range []string{"now", "catchupMs", "maxRescanMs"} {
				query.Set(key, row.Get(key))
			}
			actual, err := e.Automations.Run(query)
			if err != nil {
				t.Fatal(err)
			}
			got, _ := j.Canonical(actual)
			want, _ := j.Canonical(row.Get("value"))
			if got != want {
				t.Fatalf("Schedule changed:\n got %s\nwant %s", j.Encode(actual), j.Encode(row.Get("value")))
			}
		})
	}
}
