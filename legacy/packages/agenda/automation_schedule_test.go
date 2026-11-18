package agenda

import (
	"context"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	calendar "github.com/aristath/go-calendar"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAutomationScheduleAllowsReadsEditsAndOtherAgendaRequests(t *testing.T) {
	for _, dispatch := range []bool{true, false} {
		t.Run(fmt.Sprintf("dispatch=%t", dispatch), func(t *testing.T) {
			c := newCoordinator(t)
			defer c.engine.Automations.Close()
			c.createPair()
			root := filepath.Join(t.TempDir(), "automations")
			const id = "11111111-1111-4111-8111-111111111111"
			_, err := c.engine.Automations.Run(j.New("directory", root, "op", "ruleCreate", "now", 1000,
				"input", j.New("id", id, "name", "Calendar rule", "trigger", j.New("kind", "calendar", "event", "starting"), "action", j.New("kind", "record"), "authority", "observation")))
			if err != nil {
				t.Fatal(err)
			}
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			defer unblock()
			c.engine.Automations.Occurrences = func(context.Context, *j.Object) (*j.Object, error) {
				close(entered)
				<-release
				return j.New("occurrences", []any{j.New("itemId", 1, "title", "Scheduled event", "startEpochMs", 2000)}, "nextCursor", nil), nil
			}
			query := j.New("domain", "automations", "directory", root, "op", "schedule", "now", 2000, "catchupMs", 1000, "maxRescanMs", 3600000)
			scheduled := make(chan *j.Object, 1)
			failures := make(chan error, 1)
			go func() {
				var result any
				var err error
				if dispatch {
					var reply Object
					err = calendar.Decode(<-c.engine.Dispatch(j.Encode(query)), &reply)
					if err == nil {
						inner := obj(reply["value"])
						if inner["error"] != nil {
							err = fmt.Errorf("schedule: %v", inner["error"])
						} else {
							result, err = j.Decode(encode(inner["value"]))
						}
					}
				} else {
					result, err = c.engine.Automations.Run(query)
				}
				if err != nil {
					failures <- err
					return
				}
				scheduled <- result.(*j.Object)
			}()
			select {
			case <-entered:
			case err := <-failures:
				t.Fatal(err)
			case <-time.After(5 * time.Second):
				t.Fatal("schedule did not start")
			}
			// This is the shared stdin reader's sequence: admit another automation
			// request before reading the following TODO and calendar requests.
			completed := make(chan error, 1)
			go func() {
				queries := []Object{
					{"domain": "automations", "directory": root, "op": "ruleGet", "id": id},
					{"domain": "automations", "directory": root, "op": "ruleArchive", "id": id, "expectedRevision": 1, "now": 3000},
					c.request("todos", "update", Object{"id": 1, "patch": Object{"title": "Edited while calculating"}}),
					c.request("calendar", "entries", nil),
				}
				for _, q := range queries {
					var reply Object
					if err := calendar.Decode(<-c.engine.Dispatch(encode(q)), &reply); err != nil {
						completed <- err
						return
					}
					if reply["error"] != nil || (q["domain"] == "automations" && obj(reply["value"])["error"] != nil) {
						completed <- fmt.Errorf("%v: %v", q, reply)
						return
					}
					if q["domain"] == "calendar" && len(arr(obj(reply["value"])["entries"])) != 2 {
						completed <- fmt.Errorf("calendar did not return both sources: %v", reply)
						return
					}
				}
				completed <- nil
			}()
			select {
			case err := <-completed:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("schedule blocked agenda reads or edits")
			}
			unblock()
			select {
			case result := <-scheduled:
				if len(result.Get("due").([]any)) != 1 {
					t.Fatalf("in-flight rule snapshot changed: %s", j.Encode(result))
				}
			case err := <-failures:
				t.Fatal(err)
			case <-time.After(5 * time.Second):
				t.Fatal("schedule did not finish")
			}
			// A later calculation sees the archived rule and does not query its source.
			result, err := c.engine.Automations.Run(query)
			if err != nil || len(result.(*j.Object).Get("due").([]any)) != 0 {
				t.Fatalf("next schedule ignored the edit: %v %v", result, err)
			}
		})
	}
}
