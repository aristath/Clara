package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"testing"
)

// Drive the actual native observe/plan/settle boundary with the same clock and
// facts as the captured TS timer. Expected calls, deadlines and bytes are the
// immutable predecessor capture, not values produced by this implementation.
func TestAutonomySchedulerMatchesPinnedFairnessBusyAndRecovery(t *testing.T) {
	data, err := os.ReadFile("testdata/autonomy-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	var expected *Object
	for _, value := range arr(obj(fixture).Get("cases")) {
		if obj(value).Get("name") == "scheduler fairness busy and recovery" {
			expected = obj(value)
		}
	}
	if expected == nil {
		t.Fatal("Missing pinned TS scheduler capture")
	}
	c := autonomyClient{t: t}
	root := t.TempDir()
	generic := New("kind", "generic", "userId", "clara", "intervalMs", float64(1000))
	garden := generic.Copy().Merge(New("topic", "garden.md"))
	user := New("kind", "user", "userId", "user-1", "intervalMs", float64(2000))
	entries := []any{}
	for _, scope := range []*Object{generic, garden, user} {
		entries = append(entries, New("scope", scope, "directory", filepath.Join(root, str(scope.Get("userId"))), "canonicalUserId", scope.Get("userId")))
	}
	schedule := func(scope *Object, command string, fields *Object) any {
		return c.ok("schedule", New("scope", scope, "directory", filepath.Join(root, str(scope.Get("userId"))), "command", command).Merge(fields))
	}
	schedule(generic, "begin", New("runId", "recover", "now", float64(90000)))
	schedule(generic, "request", New("runId", "recover", "id", "rest", "minutes", float64(0)))
	var fairness any
	calls, results := []any{}, []any{}
	for _, now := range []float64{100000, 101000, 102000, 102001} {
		observations := arr(c.ok("observe", New("entries", entries, "now", now)))
		for _, value := range observations {
			entry := obj(value)
			cycle := obj(obj(entry.Get("record")).Get("cycle"))
			if cycle != nil {
				if cycle.Get("runId") == "recover" && now < 102000 {
					entry.Set("completedAt", nil)
				} else {
					entry.Set("completedAt", now)
				}
			}
			if entry.Get("observeBusy") == true && (cycle == nil || entry.Get("completedAt") != nil) {
				entry.Set("busy", obj(entry.Get("scope")).Get("userId") == "user-1" && now < 102000)
			}
		}
		plan := obj(c.ok("plan", New("entries", observations, "fairness", fairness, "now", now)))
		fairness = plan.Get("fairness")
		entry := obj(plan.Get("entry"))
		if entry == nil {
			t.Fatal("Expected one due native lane", plan)
		}
		scope := obj(entry.Get("scope"))
		calls = append(calls, New("scope", scope, "at", now))
		run := fmt.Sprintf("run-%d", len(calls))
		schedule(scope, "begin", New("runId", run, "now", now))
		schedule(scope, "request", New("runId", run, "id", "rest", "minutes", float64(0)))
		c.ok("settle", New("entry", entry, "ran", true, "delay", plan.Get("delay"), "completedAt", now, "expectedRunId", run, "now", now))
		if now != 102000 {
			results = append(results, New("value", clone(calls)))
		}
	}
	rows := []any{}
	for _, scope := range []*Object{generic, garden, user} {
		rows = append(rows, schedule(scope, "read", nil))
	}
	results = append(results, New("value", rows))
	if !j.DeepEqual(results, expected.Get("results")) {
		t.Fatalf("Native calls/rest differ from TS\n%s\nexpected\n%s", Encode(results), Encode(expected.Get("results")))
	}
	for _, path := range obj(expected.Get("files")).Keys() {
		want := obj(obj(expected.Get("files")).Get(path))
		actual, err := os.ReadFile(filepath.Join(root, path))
		info, statErr := os.Stat(filepath.Join(root, path))
		if err != nil || statErr != nil || string(actual) != want.Get("text") || float64(info.Mode().Perm()) != want.Get("mode") {
			t.Fatalf("Canonical schedule differs: %s, %v %v", path, err, statErr)
		}
	}
}

// These assertions were previously attached to the retired TS timer wrapper.
// Native policy owns eligibility/deadlines; actual timers and held model turns
// are exercised by the assembled Core tests.
func TestAutonomySchedulerAdmissionRestAndRecoveryContracts(t *testing.T) {
	type fixture struct {
		c        *autonomyClient
		root     string
		fairness any
	}
	makeFixture := func(t *testing.T) *fixture { return &fixture{c: &autonomyClient{t: t}, root: t.TempDir()} }
	schedule := func(f *fixture, scope *Object, command string, fields *Object) *Object {
		return obj(f.c.ok("schedule", New("directory", filepath.Join(f.root, str(scope.Get("userId"))), "scope", scope, "intervalMs", scope.Get("intervalMs"), "command", command).Merge(fields)))
	}
	plan := func(f *fixture, scopes []*Object, now float64, facts func(*Object)) *Object {
		entries := []any{}
		for _, scope := range scopes {
			entries = append(entries, New("scope", scope, "directory", filepath.Join(f.root, str(scope.Get("userId"))), "canonicalUserId", scope.Get("userId")))
		}
		observed := arr(f.c.ok("observe", New("entries", entries, "now", now)))
		for _, entry := range observed {
			if facts != nil {
				facts(obj(entry))
			}
		}
		p := obj(f.c.ok("plan", New("entries", observed, "fairness", f.fairness, "now", now)))
		f.fairness = p.Get("fairness")
		return p
	}
	generic := func() *Object { return New("kind", "generic", "userId", "clara", "intervalMs", float64(1000)) }
	idle := func(entry *Object) {
		if entry.Get("observeBusy") == true {
			entry.Set("busy", false)
		}
	}
	t.Run("future scopes need no busy observation", func(t *testing.T) {
		f, scope := makeFixture(t), generic()
		p := plan(f, []*Object{scope}, 100000, func(entry *Object) {
			if entry.Get("observeBusy") != false {
				t.Fatal("Future scope requested live history", entry)
			}
		})
		if p.Get("entry") != nil || p.Get("delay") != float64(1000) {
			t.Fatal("Future scope became eligible", p)
		}
	})
	t.Run("busy due wake persists without catch-up ticks", func(t *testing.T) {
		f, scope := makeFixture(t), generic()
		schedule(f, scope, "ensure", New("now", float64(100000)))
		p := plan(f, []*Object{scope}, 160000, func(entry *Object) { entry.Set("busy", true) })
		if p.Get("entry") != nil || p.Get("delay") != float64(1000) || schedule(f, scope, "read", nil).Get("nextWakeAt") != float64(101000) {
			t.Fatal("Foreground work consumed or moved the due wake", p)
		}
		p = plan(f, []*Object{scope}, 161000, idle)
		if p.Get("entry") == nil {
			t.Fatal("Due wake did not resume", p)
		}
		schedule(f, scope, "begin", New("runId", "once", "now", float64(161000)))
		f.c.ok("settle", New("entry", p.Get("entry"), "ran", true, "completedAt", float64(161000), "expectedRunId", "once", "now", float64(161000), "delay", p.Get("delay")))
		if next := schedule(f, scope, "read", nil); next.Get("nextWakeAt") != float64(162000) {
			t.Fatal("Missed intervals were replayed", next)
		}
		if p = plan(f, []*Object{scope}, 161001, idle); p.Get("entry") != nil {
			t.Fatal("One overdue wake ran twice", p)
		}
	})
	t.Run("long rest permits other due topics and keeps both minimums", func(t *testing.T) {
		f := makeFixture(t)
		garden := generic().Merge(New("topic", "garden.md", "intervalMs", float64(7200000)))
		world := garden.Copy().Merge(New("topic", "world.md"))
		p := plan(f, []*Object{garden, world}, 100000, idle)
		for i, scope := range []*Object{garden, world} {
			if obj(obj(p.Get("entry")).Get("scope")).Get("topic") != scope.Get("topic") {
				t.Fatal("Due topics did not share the serial lane", p)
			}
			run := fmt.Sprintf("topic-%d", i)
			now := float64(100000 + i)
			schedule(f, scope, "begin", New("runId", run, "now", now))
			schedule(f, scope, "request", New("runId", run, "id", "rest", "minutes", float64(0)))
			f.c.ok("settle", New("entry", p.Get("entry"), "ran", true, "completedAt", now, "expectedRunId", run, "now", now, "delay", p.Get("delay")))
			p = plan(f, []*Object{garden, world}, now+1, idle)
		}
		if p.Get("entry") != nil || schedule(f, garden, "read", nil).Get("nextWakeAt") != float64(7300000) || schedule(f, world, "read", nil).Get("nextWakeAt") != float64(7300001) {
			t.Fatal("A topic restarted before its configured minimum", p)
		}
	})
	t.Run("unfinished cycle schedules rest from actual completion after reopening", func(t *testing.T) {
		f, scope := makeFixture(t), generic()
		schedule(f, scope, "begin", New("runId", "old", "now", float64(90000)))
		schedule(f, scope, "request", New("runId", "old", "id", "rest", "minutes", float64(30)))
		pending := func(entry *Object) { entry.Set("completedAt", nil) }
		if p := plan(f, []*Object{scope}, 110000, pending); p.Get("entry") != nil || schedule(f, scope, "read", nil).Get("nextWakeAt") != nil {
			t.Fatal("Pending work started resting", p)
		}
		completed := func(entry *Object) { idle(entry); entry.Set("completedAt", float64(110000)) }
		if p := plan(f, []*Object{scope}, 111000, completed); p.Get("entry") != nil {
			t.Fatal("Recovered cycle ran again", p)
		}
		f.c = &autonomyClient{t: t}
		row := schedule(f, scope, "read", nil)
		if row.Get("completedAt") != float64(110000) || row.Get("nextWakeAt") != float64(1910000) {
			t.Fatal("Reopening changed saved rest", row)
		}
	})
	t.Run("disabled scope and ineligible context keep bounded retries", func(t *testing.T) {
		f, scope := makeFixture(t), generic()
		schedule(f, scope, "ensure", New("now", float64(90000)))
		if p := plan(f, nil, 100000, idle); p.Get("entry") != nil || p.Get("delay") != float64(60000) || schedule(f, scope, "read", nil).Get("nextWakeAt") != float64(91000) {
			t.Fatal("Disabled scope lost its deadline", p)
		}
		p := plan(f, []*Object{scope}, 100000, idle)
		f.c.ok("settle", New("entry", p.Get("entry"), "ran", false, "failed", false, "busy", false, "now", float64(100000), "delay", p.Get("delay")))
		if schedule(f, scope, "read", nil).Get("nextWakeAt") != float64(101000) {
			t.Fatal("No eligible context caused a spin")
		}
		p = plan(f, []*Object{scope}, 101000, idle)
		delay := f.c.ok("settle", New("entry", p.Get("entry"), "ran", false, "failed", false, "busy", true, "now", float64(101000), "delay", p.Get("delay")))
		if delay != float64(1000) || schedule(f, scope, "read", nil).Get("nextWakeAt") != float64(101000) {
			t.Fatal("Late foreground work lost the due wake or spun", delay)
		}
	})
	t.Run("failed profile yields to another due profile", func(t *testing.T) {
		f := makeFixture(t)
		a := New("kind", "user", "userId", "user-1", "intervalMs", float64(1000))
		b := a.Copy().Merge(New("userId", "user-2"))
		for _, scope := range []*Object{a, b} {
			schedule(f, scope, "ensure", New("now", float64(90000)))
		}
		p := plan(f, []*Object{a, b}, 100000, idle)
		if obj(obj(p.Get("entry")).Get("scope")).Get("userId") != "user-1" {
			t.Fatal(p)
		}
		f.c.ok("settle", New("entry", p.Get("entry"), "ran", false, "failed", true, "now", float64(100000), "delay", p.Get("delay")))
		p = plan(f, []*Object{a, b}, 100001, idle)
		if obj(obj(p.Get("entry")).Get("scope")).Get("userId") != "user-2" {
			t.Fatal("Failed profile blocked healthy scope", p)
		}
	})
}
