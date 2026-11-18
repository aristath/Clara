package store

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	calendar "github.com/aristath/go-calendar"
)

func TestEditsRecheckRevisionAfterNormalization(t *testing.T) {
	for _, scenario := range []string{"merge", "expectedRevision", "delete"} {
		t.Run(scenario, func(t *testing.T) {
			engine := NewEngine()
			root := t.TempDir()
			config, err := filepath.Abs("../../../data/calendar.json")
			if err != nil {
				t.Fatal(err)
			}
			request := func(q Object) Object {
				q["directory"] = root
				q["calendarConfig"] = config
				q["now"] = float64(10000)
				return q
			}
			item, err := engine.Run(request(Object{"op": "create", "input": testInput()}))
			if err != nil {
				t.Fatal(err)
			}
			id := object(item)["id"]
			otherConfig := config
			configured, err := calendar.LoadConfig(config)
			if err != nil {
				t.Fatal(err)
			}
			if scenario == "merge" {
				alternate := configured
				alternate.TimeZone = "UTC"
				data, err := jsonBytes(alternate, false)
				if err != nil {
					t.Fatal(err)
				}
				otherConfig = filepath.Join(t.TempDir(), "calendar.json")
				if err = os.WriteFile(otherConfig, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			entered := make(chan struct{})
			release := make(chan struct{})
			var calls atomic.Int32
			original := calendarExecute
			calendarExecute = func(ctx context.Context, b calendar.Request, c calendar.Config) (any, error) {
				if calls.Add(1) == 1 {
					close(entered)
					<-release
				}
				return original(ctx, b, c)
			}
			released := false
			t.Cleanup(func() {
				if !released {
					close(release)
				}
				calendarExecute = original
			})
			q := request(Object{"op": "update", "id": id, "patch": Object{"title": "New title"}})
			if scenario == "expectedRevision" {
				q["context"] = Object{"expectedRevision": float64(0)}
			}
			data, _ := jsonBytes(q, false)
			first := engine.Dispatch(data)
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("normalization did not begin")
			}
			// A synchronous read/edit must work while normalization is suspended.
			second := make(chan error, 1)
			go func() {
				row, err := engine.Run(request(Object{"op": "get", "id": id}))
				if err == nil && object(row)["title"] != "Appointment" {
					err = context.Canceled
				}
				if err == nil {
					if scenario == "delete" {
						_, err = engine.Run(request(Object{"op": "delete", "id": id}))
					} else {
						update := request(Object{"op": "update", "id": id, "patch": Object{"description": "Other edit"}})
						update["calendarConfig"] = otherConfig
						_, err = engine.Run(update)
					}
				}
				second <- err
			}()
			select {
			case err := <-second:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				close(release)
				released = true
				<-first
				<-second
				t.Fatal("normalization blocked storage access")
			}
			close(release)
			released = true
			var reply Object
			if err = decode(<-first, &reply); err != nil {
				t.Fatal(err)
			}
			if reply["error"] != nil {
				t.Fatal(reply)
			}
			if scenario != "merge" {
				if reply["value"] != nil {
					t.Fatalf("stale edit applied: %v", reply)
				}
			} else {
				row := object(reply["value"])
				if row["title"] != "New title" || row["description"] != "Other edit" {
					t.Fatalf("disjoint edit lost: %v", row)
				}
				if object(row["at"])["timeZone"] != configured.TimeZone {
					t.Fatalf("another request replaced normalization config: %v", row)
				}
			}
			calendarExecute = original
		})
	}
}

func TestCreationAllowsReadsBeforeNormalizationFinishes(t *testing.T) {
	engine := NewEngine()
	root := t.TempDir()
	config, err := filepath.Abs("../../../data/calendar.json")
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	original := calendarExecute
	calendarExecute = func(ctx context.Context, request calendar.Request, config calendar.Config) (any, error) {
		close(entered)
		<-release
		return original(ctx, request, config)
	}
	released := false
	var creation <-chan []byte
	creationFinished := false
	type readReply struct {
		value any
		err   error
	}
	var read chan readReply
	readPending := false
	t.Cleanup(func() {
		if !released {
			close(release)
		}
		if creation != nil && !creationFinished {
			<-creation
		}
		if readPending {
			<-read
		}
		calendarExecute = original
	})
	data, err := jsonBytes(Object{"op": "create", "directory": root, "calendarConfig": config, "input": testInput()}, false)
	if err != nil {
		t.Fatal(err)
	}
	creation = engine.Dispatch(data)
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("Creation normalization did not start")
	}
	read = make(chan readReply, 1)
	readPending = true
	go func() {
		value, err := engine.Run(Object{"op": "get", "directory": root, "id": float64(1)})
		read <- readReply{value, err}
	}()
	select {
	case reply := <-read:
		readPending = false
		if reply.err != nil || reply.value != nil {
			t.Fatalf("Unpublished creation was visible: %v %v", reply.value, reply.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Creation normalization prevented a synchronous read")
	}
	close(release)
	released = true
	var reply Object
	data = <-creation
	creationFinished = true
	if err := decode(data, &reply); err != nil || reply["error"] != nil {
		t.Fatalf("Creation failed: %v %v", reply, err)
	}
	item, err := engine.Run(Object{"op": "get", "directory": root, "id": float64(1)})
	if err != nil || object(item)["title"] != "Appointment" {
		t.Fatalf("Completed creation was not visible: %v %v", item, err)
	}
}
func TestOutboxValidation(t *testing.T) {
	for _, field := range []string{"id", "targetRuleId", "lineageRuleIds"} {
		input := Object{"id": "valid", "kind": "calendar", "occurredAt": float64(1), "payload": Object{}}
		input[field] = "bad\x00text"
		if field == "lineageRuleIds" {
			input[field] = []any{"bad\x00text"}
		}
		if _, err := newEvent(input, float64(1)); err == nil || !strings.Contains(err.Error(), "invalid") {
			t.Fatalf("%s accepted control character", field)
		}
	}
	for _, field := range []string{"lastError", "deliveredAt"} {
		r, err := newEvent(Object{"id": "valid", "kind": "calendar", "occurredAt": float64(1), "payload": Object{}}, float64(1))
		if err != nil {
			t.Fatal(err)
		}
		delete(r, field)
		if validateOutbox(r) == nil {
			t.Fatalf("missing %s accepted", field)
		}
	}
}

func TestMutationClockIsSampledAfterNormalization(t *testing.T) {
	s := testStore(t)
	now := float64(1000)
	s.files.now = func() float64 { return now }
	original := calendarExecute
	calendarExecute = func(ctx context.Context, input calendar.Request, config calendar.Config) (any, error) {
		result, err := original(ctx, input, config)
		now += 1000 // Time passes while normalization is in flight.
		return result, err
	}
	defer func() { calendarExecute = original }()
	item := create(t, s)
	record, err := s.files.get(item["id"])
	if err != nil || record["createdAt"] != float64(2000) || record["updatedAt"] != float64(2000) {
		t.Fatalf("create used a stale clock: %v %v", record, err)
	}
	now = 3000
	if _, err = s.update(item["id"], Object{"title": "Updated"}, nil); err != nil {
		t.Fatal(err)
	}
	record, err = s.files.get(item["id"])
	if err != nil || record["createdAt"] != float64(2000) || record["updatedAt"] != float64(4000) {
		t.Fatalf("update used a stale clock: %v %v", record, err)
	}
	now = 5000
	if deleted, err := s.delete(item["id"], nil); err != nil || !deleted {
		t.Fatalf("delete: %v %v", deleted, err)
	}
	if at, err := s.files.deletedAt(item["id"]); err != nil || at != float64(5000) {
		t.Fatalf("deletion time: %v %v", at, err)
	}
	rows := pending(t, s)
	if len(rows) != 3 {
		t.Fatal(rows)
	}
	for i, at := range []float64{2000, 4000, 5000} {
		r := object(rows[i])
		if r["createdAt"] != at || object(r["event"])["occurredAt"] != at {
			t.Fatalf("outbox timestamp: %v", r)
		}
	}
}
