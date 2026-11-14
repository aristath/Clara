package agenda

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	calendar "github.com/aristath/go-calendar"
)

// The real calculation library runs in a disposable process. Blocking after
// receiving its input proves cancellation terminates an already running child.
func TestAgendaCalculatorProcess(t *testing.T) {
	args := os.Args
	if len(args) < 3 || args[len(args)-2] != "--" {
		return
	}
	path := args[len(args)-1]
	data, err := os.ReadFile(path)
	if err != nil {
		panic(err)
	}
	var options struct {
		Started string `json:"testStarted"`
	}
	if err = json.Unmarshal(data, &options); err != nil {
		panic(err)
	}
	input, err := io.ReadAll(os.Stdin)
	if err != nil {
		panic(err)
	}
	if options.Started != "" {
		if err = os.WriteFile(options.Started, []byte(strconv.Itoa(os.Getpid())), 0600); err != nil {
			panic(err)
		}
		for {
			time.Sleep(time.Hour)
		}
	}
	config, err := calendar.LoadConfig(path)
	if err == nil {
		data, err = calendar.ResponseBytes(context.Background(), input, config)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if _, err = os.Stdout.Write(append(data, '\n')); err != nil {
		panic(err)
	}
	os.Exit(0)
}

type coordinator struct {
	t                     *testing.T
	engine                *Engine
	events, todos, config string
	sequence              int
}

func newCoordinator(t *testing.T) *coordinator {
	t.Helper()
	root := t.TempDir()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(root, "calculator")
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }
	if err = os.WriteFile(script, []byte("#!/bin/sh\nexec "+quote(binary)+" -test.run=^TestAgendaCalculatorProcess$ -- \"$1\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "calendar.json")
	if err = os.WriteFile(config, []byte(`{"timeZone":"Europe/Athens","maxRequestBytes":268435456,"maxResponseBytes":134217728,"pageSize":1000}`), 0600); err != nil {
		t.Fatal(err)
	}
	engine := NewEngine(script)
	attachTaskService(t, engine)
	return &coordinator{t: t, engine: engine, events: filepath.Join(root, "events"), todos: filepath.Join(root, "todos"), config: config}
}
func (c *coordinator) request(domain, op string, fields Object) Object {
	c.sequence++
	q := Object{"domain": domain, "op": op, "calendarConfig": c.config}
	switch domain {
	case "events":
		q["directory"], q["handle"] = c.events, "owner"
	case "todos":
		q["directory"] = c.todos
	case "calendar":
		q["eventsDirectory"], q["eventHandle"], q["todosDirectory"] = c.events, "owner", c.todos
		q["requestId"] = strconv.Itoa(c.sequence)
		q["from"], q["to"] = 0, 2000000000000
	}
	for k, v := range fields {
		q[k] = v
	}
	return q
}
func (c *coordinator) call(domain, op string, fields Object) any {
	c.t.Helper()
	return dispatchValue(c.t, c.engine, c.request(domain, op, fields))
}
func (c *coordinator) createPair() {
	c.t.Helper()
	c.call("events", "create", Object{"input": Object{"title": "Event", "at": "2026-01-01T09:00:00Z"}})
	c.call("todos", "create", Object{"input": Object{"title": "Todo", "dueAt": "2026-01-01T09:00:00Z"}})
}

func TestSharedOwnerPagingAndEdits(t *testing.T) {
	c := newCoordinator(t)
	c.call("events", "create", Object{"input": Object{"title": "Basil event", "at": "2026-01-01T09:00:00Z", "recurrence": Object{"frequency": "daily", "count": 3}}})
	c.call("todos", "create", Object{"input": Object{"title": "Basil todo", "dueAt": "2026-01-01T09:00:00Z"}})
	dependency := obj(c.call("todos", "create", Object{"input": Object{"title": "Hidden dependency"}}))
	c.call("todos", "update", Object{"id": 1, "patch": Object{"dependencyIds": []any{dependency["id"]}}})
	rows := []any{}
	var cursor any
	for i := 0; i < 5; i++ {
		fields := Object{"limit": 1, "query": "basil"}
		if cursor != nil {
			fields["cursor"] = cursor
		}
		page := obj(c.call("calendar", "entries", fields))
		rows = append(rows, arr(page["entries"])...)
		cursor = page["nextCursor"]
		if cursor == nil {
			break
		}
	}
	if cursor != nil || len(rows) != 4 || obj(rows[0])["kind"] != "event" || obj(rows[1])["id"] != "todo:1" || obj(rows[1])["blocked"] != true {
		t.Fatal(rows, cursor)
	}
	for i := 1; i < len(rows); i++ {
		if num(obj(rows[i])["startEpochMs"]) < num(obj(rows[i-1])["startEpochMs"]) {
			t.Fatal("page order changed", rows)
		}
	}
	for _, descending := range []bool{false, true} {
		page := obj(c.call("calendar", "occurrences", Object{"query": "basil", "descending": descending, "limit": 2}))
		occurrences := arr(page["occurrences"])
		if len(occurrences) != 2 || page["truncated"] != true || page["nextCursor"] == nil {
			t.Fatal(page)
		}
		next := obj(c.call("calendar", "occurrences", Object{"query": "basil", "descending": descending, "limit": 2, "cursor": page["nextCursor"]}))
		last := arr(next["occurrences"])
		if len(last) != 1 || next["nextCursor"] != nil {
			t.Fatal(next)
		}
		if (num(obj(occurrences[0])["startEpochMs"]) > num(obj(last[0])["startEpochMs"])) != descending {
			t.Fatal("event page direction changed")
		}
	}
	c.call("events", "update", Object{"id": "1", "patch": Object{"title": "Edited event"}})
	c.call("todos", "update", Object{"id": "1", "patch": Object{"title": "Edited todo"}})
	page := obj(c.call("calendar", "entries", nil))
	if obj(arr(page["entries"])[0])["title"] != "Edited event" || obj(arr(page["entries"])[1])["title"] != "Edited todo" {
		t.Fatal("calendar used a separate stale owner", page)
	}
}

func TestEquivalentCursorEncodings(t *testing.T) {
	for _, op := range []string{"entries", "occurrences"} {
		t.Run(op, func(t *testing.T) {
			c := newCoordinator(t)
			c.createPair()
			c.call("events", "create", Object{"input": Object{"title": "Later", "at": "2026-01-02"}})
			first := obj(c.call("calendar", op, Object{"limit": 1}))
			data, err := base64.RawURLEncoding.DecodeString(text(first["nextCursor"]))
			if err != nil {
				t.Fatal(err)
			}
			// A harmless extra field exercises alphabet differences; trailing JSON
			// whitespace ensures the equivalent padded forms actually need padding.
			var position Object
			if err = calendar.Decode(data, &position); err != nil {
				t.Fatal(err)
			}
			position["note"] = "\uffff\uffff"
			data = encode(position)
			for len(data)%3 != 1 {
				data = append(data, ' ')
			}
			if !strings.ContainsAny(base64.StdEncoding.EncodeToString(data), "+/") {
				t.Fatal("test cursor does not exercise the standard Base64 alphabet")
			}
			want := c.call("calendar", op, Object{"limit": 1, "cursor": first["nextCursor"]})
			for _, encoding := range []*base64.Encoding{base64.RawURLEncoding, base64.URLEncoding, base64.RawStdEncoding, base64.StdEncoding} {
				got := c.call("calendar", op, Object{"limit": 1, "cursor": encoding.EncodeToString(data)})
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("equivalent cursor changed page: %v; want %v", got, want)
				}
			}
		})
	}
}

func TestUnavailableSourcePreservesHealthyWorkAndRecovers(t *testing.T) {
	for _, broken := range []string{"events", "todos"} {
		t.Run(broken, func(t *testing.T) {
			c := newCoordinator(t)
			c.createPair()
			root, record, healthy := c.events, "items/0000/1.json", "todos"
			if broken == "todos" {
				root, record, healthy = c.todos, "active/1.json", "events"
			}
			before, err := os.ReadFile(filepath.Join(root, record))
			if err != nil {
				t.Fatal(err)
			}
			guard := filepath.Join(root, "initialized")
			if err = os.Rename(guard, guard+".saved"); err != nil {
				t.Fatal(err)
			}
			if err = os.Mkdir(guard, 0700); err != nil {
				t.Fatal(err)
			}
			page := obj(c.call("calendar", "entries", nil))
			if len(arr(page["entries"])) != 1 || len(arr(page["warnings"])) != 1 {
				t.Fatal(page)
			}
			c.call(healthy, "create", Object{"input": Object{"title": "Healthy work", "at": "2026-01-02", "dueAt": "2026-01-02"}})
			after, err := os.ReadFile(filepath.Join(root, record))
			if err != nil || !reflect.DeepEqual(before, after) {
				t.Fatal("unavailable source was changed", err)
			}
			if err = os.Remove(guard); err != nil {
				t.Fatal(err)
			}
			if err = os.Rename(guard+".saved", guard); err != nil {
				t.Fatal(err)
			}
			page = obj(c.call("calendar", "entries", nil))
			if len(arr(page["entries"])) != 3 || len(arr(page["warnings"])) != 0 {
				t.Fatal("source did not recover", page)
			}
		})
	}
}

func TestActiveCancellationKeepsBothStoresResponsive(t *testing.T) {
	for _, op := range []string{"entries", "occurrences"} {
		t.Run(op, func(t *testing.T) {
			c := newCoordinator(t)
			c.createPair()
			started := filepath.Join(t.TempDir(), "started")
			config, err := os.ReadFile(c.config)
			if err != nil {
				t.Fatal(err)
			}
			var settings Object
			if err = json.Unmarshal(config, &settings); err != nil {
				t.Fatal(err)
			}
			settings["testStarted"] = started
			blockedConfig := filepath.Join(filepath.Dir(started), "calendar.json")
			if err = os.WriteFile(blockedConfig, encode(settings), 0600); err != nil {
				t.Fatal(err)
			}
			result := c.engine.Dispatch(encode(c.request("calendar", op, Object{"calendarConfig": blockedConfig, "requestId": "blocked"})))
			t.Cleanup(func() {
				c.engine.Dispatch(encode(Object{"domain": "calendar", "op": "cancel", "requestId": "blocked"}))
			})
			deadline := time.Now().Add(5 * time.Second)
			var pid int
			for time.Now().Before(deadline) {
				if data, err := os.ReadFile(started); err == nil {
					pid, err = strconv.Atoi(string(data))
					if err != nil {
						t.Fatal(err)
					}
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if pid == 0 {
				t.Fatal("calculator did not start")
			}
			completed := make(chan struct{})
			go func() {
				c.call("events", "get", Object{"id": 1})
				c.call("todos", "update", Object{"id": 1, "patch": Object{"title": "Changed while calculating"}})
				close(completed)
			}()
			select {
			case <-completed:
			case <-time.After(5 * time.Second):
				t.Fatal("calculation blocked storage")
			}
			if cancelled := c.call("calendar", "cancel", Object{"requestId": "blocked"}); cancelled != true {
				t.Fatal("active calculator was not registered")
			}
			select {
			case data := <-result:
				var reply Object
				if err = calendar.Decode(data, &reply); err != nil || reply["error"] != "Calendar operation cancelled" {
					t.Fatal(string(data), err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("active calculator did not stop")
			}
			if err = syscall.Kill(pid, 0); err != syscall.ESRCH {
				t.Fatalf("calculator %d survived cancellation: %v", pid, err)
			}
			page := obj(c.call("calendar", "entries", nil))
			if len(arr(page["entries"])) != 2 || obj(arr(page["entries"])[1])["title"] != "Changed while calculating" {
				t.Fatal("stores did not remain usable", page)
			}
		})
	}
}
