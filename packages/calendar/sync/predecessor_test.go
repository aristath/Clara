package calendarsync

import (
	"os"
	"path/filepath"
	"testing"

	calendar "github.com/aristath/go-calendar"
	events "github.com/aristath/go-calendar/store"
	j "github.com/aristath/go-storage/jsonvalue"
)

func require(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func TestTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	require(t, err)
	value, err := j.Decode(data)
	require(t, err)
	config, err := filepath.Abs("../../../data/calendar.json")
	require(t, err)
	for _, scenario := range arr(obj(value).Get("cases")) {
		scenario := obj(scenario)
		t.Run(str(scenario.Get("name")), func(t *testing.T) {
			root := t.TempDir()
			eventDir := filepath.Join(root, "events")
			path := filepath.Join(root, "sync")
			clock := float64(1793268000000)
			store := events.NewEngine()
			event := func(q Object) (any, error) {
				q["directory"] = eventDir
				q["handle"] = "fixture"
				q["now"] = clock
				q["calendarConfig"] = config
				return store.Run(q)
			}
			engine := NewEngine(event)
			var guard any
			remote := j.New()
			calls := []any{}
			results := []any{}
			writable, failSnapshot, loseWrite := true, false, false
			query := func(op string, fields ...any) any {
				q := j.New("op", op).Merge(j.New(fields...))
				var m Object
				require(t, j.Unmarshal(j.Encode(q), &m))
				v, e := event(m)
				require(t, e)
				return ordered(v)
			}
			calculate := func(op string, fields ...any) any {
				q := j.New("operation", op).Merge(j.New(fields...))
				c, e := calendar.LoadConfig(config)
				require(t, e)
				v, e := calendar.EvaluateJSON(t.Context(), j.Encode(q), c, calendar.Evaluate)
				require(t, e)
				r, e := j.Decode(v)
				require(t, e)
				return r
			}
			run := func(op, calendarID string, fields ...any) *j.Object {
				q := j.New("op", op, "directory", "/fixture/events", "handle", "fixture", "syncDirectory", path, "calendarConfig", config, "calendar", calendarID, "defaultCalendar", "main", "now", clock, "guard", guard).Merge(j.New(fields...))
				var m Object
				require(t, j.Unmarshal(j.Encode(q), &m))
				reply := obj(ordered(engine.Run(m)))
				guard = reply.Get("guard")
				return reply
			}
			for _, action := range arr(scenario.Get("actions")) {
				a := obj(action)
				switch a.Get("op") {
				case "advance":
					clock += num(a.Get("ms"))
				case "create":
					query("create", "input", a.Get("input"))
				case "update":
					query("update", "id", a.Get("id"), "patch", a.Get("patch"))
				case "delete":
					query("delete", "id", a.Get("id"))
				case "remote":
					v := calculate("normalizeEvent", "event", a.Get("input"))
					components := calculate("icalEncode", "event", v, "uid", a.Get("uid"), "modifiedAt", clock)
					remote.Set(str(a.Get("uid")), j.New("version", digest(string(j.Encode(components))), "components", components))
				case "remote-delete":
					remote.Del(str(a.Get("uid")))
				case "writable":
					writable = a.Get("value") == true
				case "fail-snapshot":
					failSnapshot = true
				case "lose-write":
					loseWrite = true
				case "reopen":
					query("close")
					engine = NewEngine(event)
				case "sync":
					errors := []any{}
					for _, calendarID := range []string{"main", "second"} {
						name := "Main"
						if calendarID == "second" {
							name = "Second"
						}
						calls = append(calls, j.New("op", "snapshot", "calendar", calendarID))
						if failSnapshot {
							failSnapshot = false
							errors = append(errors, name+": offline")
							continue
						}
						items := []any{}
						for _, uid := range remote.Keys() {
							if (calendarID == "second") == (uid == "second-event") {
								items = append(items, j.New("uid", uid).Merge(obj(remote.Get(uid))))
							}
						}
						reply := run("scan", calendarID, "snapshot", j.New("writable", writable, "events", items))
						if reply.Has("error") {
							errors = append(errors, name+": "+str(reply.Get("error")))
							continue
						}
						scanned := obj(reply.Get("result"))
						for _, e := range arr(scanned.Get("errors")) {
							errors = append(errors, name+": "+str(e))
						}
						for _, item := range arr(scanned.Get("items")) {
							uid := str(obj(item).Get("uid"))
							reply = run("step", calendarID, "item", item, "writable", writable)
							if reply.Has("error") {
								errors = append(errors, name+" / "+uid+": "+str(reply.Get("error")))
								continue
							}
							write := obj(reply.Get("result"))
							if write == nil {
								continue
							}
							calls = append(calls, j.New("op", "write", "calendar", calendarID, "uid", uid, "version", write.Get("version"), "components", write.Get("components")))
							var version any
							if len(arr(write.Get("components"))) > 0 {
								version = digest(string(j.Encode(write.Get("components"))))
								remote.Set(uid, j.New("version", version, "components", write.Get("components")))
							} else {
								remote.Del(uid)
							}
							if loseWrite {
								loseWrite = false
								errors = append(errors, name+" / "+uid+": connection lost")
								continue
							}
							response := j.New("version", version, "components", write.Get("components"))
							reply = run("ack", calendarID, "item", item, "write", write, "response", response)
							if reply.Has("error") {
								errors = append(errors, name+" / "+uid+": "+str(reply.Get("error")))
							}
						}
					}
					files := j.New()
					_ = filepath.WalkDir(path, func(file string, d os.DirEntry, e error) error {
						if e == nil && !d.IsDir() {
							b, e := os.ReadFile(file)
							require(t, e)
							rel, e := filepath.Rel(path, file)
							require(t, e)
							files.Set(rel, string(b))
						}
						return nil
					})
					remoteRows := []any{}
					for _, uid := range remote.Keys() {
						remoteRows = append(remoteRows, []any{uid, remote.Get(uid)})
					}
					results = append(results, j.New("errors", errors, "events", query("snapshot"), "files", files, "remote", remoteRows, "calls", calls))
					calls = []any{}
				}
			}
			expected := arr(scenario.Get("results"))
			if len(results) != len(expected) {
				t.Fatal("pass count differs")
			}
			for i, result := range results {
				if scenario.Get("name") == "lost write receipt recovers" && i > 0 {
					// Intentional correction: the predecessor rewrote a confirmed remote write.
					// Preserve its event results and remote meaning, with no repeated effect.
					got, want := obj(result), obj(expected[i])
					if !j.DeepEqual(got.Get("events"), want.Get("events")) || !j.DeepEqual(got.Get("errors"), want.Get("errors")) {
						t.Fatal("lost receipt changed local results")
					}
					for _, call := range arr(got.Get("calls")) {
						if obj(call).Get("op") == "write" {
							t.Fatal("confirmed remote effect was repeated")
						}
					}
					actualRemote, expectedRemote := arr(got.Get("remote")), arr(want.Get("remote"))
					if len(actualRemote) != 1 || len(expectedRemote) != 1 {
						t.Fatal("remote identity lost")
					}
					a, b := arr(actualRemote[0]), arr(expectedRemote[0])
					if a[0] != b[0] {
						t.Fatal("UID changed")
					}
					left := calculate("icalDecode", "components", obj(a[1]).Get("components"))
					right := calculate("icalDecode", "components", obj(b[1]).Get("components"))
					if !j.DeepEqual(left, right) {
						t.Fatal("remote content changed")
					}
					for _, text := range obj(got.Get("files")).Values() {
						v, e := j.Decode([]byte(str(text)))
						require(t, e)
						link := obj(obj(v).Get("link"))
						if link.Has("pending") || link.Get("remoteVersion") != obj(a[1]).Get("version") || !j.DeepEqual(link.Get("components"), obj(a[1]).Get("components")) {
							t.Fatal("confirmed publication state differs from remote")
						}
					}
					continue
				}
				if !j.DeepEqual(result, expected[i]) {
					got, expected := j.Pretty(result), j.Pretty(expected[i])
					t.Fatalf("pass %d differs\nactual %s\nexpected %s", i, got, expected)
				}
			}
		})
	}
}
