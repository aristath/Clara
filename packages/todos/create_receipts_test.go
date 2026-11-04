package todos

import (
	"context"
	"errors"
	calendar "github.com/aristath/go-calendar"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestCreateRequestSurvivesRestartDeletionAndRecurrence(t *testing.T) {
	h := newHarness(t)
	input := recurrence()
	input["requestId"] = "phone-create"
	input["done"] = true
	first := h.create(input)
	h.restart()
	if again := h.create(input); again["id"] != first["id"] {
		t.Fatal("retry created a task", again)
	}
	if items := array(h.must("query", Object{"options": Object{"archived": "all"}})); len(items) != 2 {
		t.Fatal("retry created another successor", items)
	}
	events := len(h.names("outbox"))
	h.update(first["id"], Object{"archived": true})
	if again := h.create(input); again["id"] != first["id"] {
		t.Fatal("archive lost receipt")
	}
	h.must("delete", Object{"id": first["id"]})
	h.restart()
	afterDelete := len(h.names("outbox"))
	h.assertError("create", Object{"input": input}, "was deleted")
	if h.must("get", Object{"id": first["id"]}) != nil {
		t.Fatal("retry resurrected deleted task")
	}
	if len(h.names("outbox")) != afterDelete || events != 2 {
		t.Fatal("retry emitted an event")
	}
	input["title"] = "Different intent"
	h.assertError("create", Object{"input": input}, "different input")
}
func TestOverlappingCreateRequestsRecheckAfterDateWork(t *testing.T) {
	for _, operation := range []string{"normalizeDate", "adjacent"} {
		t.Run(operation, func(t *testing.T) {
			h := newHarness(t)
			input := recurrence()
			input["requestId"] = "overlapping"
			if operation == "adjacent" {
				input["done"] = true
			}
			original := calendarExecute
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			calendarExecute = func(ctx context.Context, q calendar.Request, c calendar.Config) (any, error) {
				if q.Operation == operation {
					once.Do(func() { close(entered); <-release })
				}
				return original(ctx, q, c)
			}
			request, _ := jsonBytes(Object{"op": "create", "directory": h.root, "calendarConfig": h.config, "input": input}, false)
			first := h.e.Dispatch(request)
			<-entered
			calendarExecute = original
			second := h.create(input)
			close(release)
			var reply Object
			if err := decode(<-first, &reply); err != nil || reply["error"] != nil {
				t.Fatal(reply, err)
			}
			if object(reply["value"])["id"] != second["id"] {
				t.Fatal("overlapping requests created different tasks", reply, second)
			}
			expected := 1
			if operation == "adjacent" {
				expected = 2
			}
			if len(array(h.must("query", nil))) != expected || len(h.names("outbox")) != expected {
				t.Fatal("duplicate effect")
			}
		})
	}
}
func TestCreateReceiptRecoveryAndDamageIsolation(t *testing.T) {
	h := newHarness(t)
	input := Object{"title": "Retained", "requestId": "interrupted"}
	renameFile = func(a, b string) error {
		if filepath.Base(filepath.Dir(b)) == "creates" {
			return errors.New("receipt unavailable")
		}
		return os.Rename(a, b)
	}
	first := h.create(input)
	h.restart()
	if again := h.create(input); again["id"] != first["id"] {
		t.Fatal("pending receipt lost", again)
	}
	renameFile = os.Rename
	h.now += 3001
	h.restart()
	h.create(input)
	if len(h.names("operations")) != 0 {
		t.Fatal("receipt recovery unfinished")
	}
	if err := os.WriteFile(filepath.Join(h.root, createReceiptPath("interrupted")), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	h.assertError("create", Object{"input": input}, "JSON")
	if h.create(Object{"title": "Healthy", "requestId": "unrelated"})["id"] == nil {
		t.Fatal("damaged receipt blocked healthy work")
	}
	if len(array(h.must("query", nil))) != 2 {
		t.Fatal("damaged receipt duplicated task")
	}
}
