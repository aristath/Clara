package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

type autonomyClient struct {
	t     *testing.T
	guard *Object
}

func (c *autonomyClient) call(action string, fields *Object) *Object {
	c.t.Helper()
	q := New("op", "autonomy", "action", action, "guard", c.guard).Merge(fields)
	// Match JSON transport number representations, including timestamps.
	reply, err := Decode(requestTestReply(Encode(q)))
	if err != nil {
		c.t.Fatal(err)
	}
	result := obj(obj(reply).Get("value"))
	if result == nil {
		c.t.Fatalf("missing native result: %s", Encode(reply))
	}
	c.guard = obj(result.Get("guard"))
	return result
}
func (c *autonomyClient) ok(action string, fields *Object) any {
	c.t.Helper()
	result := c.call(action, fields)
	if result.Has("error") {
		c.t.Fatal(result.Get("error"))
	}
	return result.Get("value")
}
func TestAutonomyRetainsUnavailableRecordsAndHealthyScopes(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	scope := New("kind", "generic", "userId", "clara", "intervalMs", 1000)
	entry := New("scope", scope, "directory", filepath.Join(root, "clara"), "canonicalUserId", "clara")
	q := New("scope", scope, "directory", entry.Get("directory"), "command", "begin", "runId", "first", "now", 1000)
	c.ok("schedule", q)
	path := filepath.Join(root, "clara", "autonomy", "generic.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(path, path+".retained"); err != nil {
		t.Fatal(err)
	}
	healthy := New("scope", New("kind", "user", "userId", "user-1", "intervalMs", 1000), "directory", filepath.Join(root, "user-1"), "canonicalUserId", "user-1")
	observations := arr(c.ok("observe", New("entries", []any{entry, healthy}, "now", 10000)))
	if !obj(observations[0]).Has("error") || obj(observations[1]).Has("error") {
		t.Fatalf("failure isolation: %s", Encode(observations))
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("missing state replaced: %v", err)
	}
	if err = os.Rename(path+".retained", path); err != nil {
		t.Fatal(err)
	}
	c.ok("schedule", New("scope", scope, "directory", entry.Get("directory"), "command", "read"))
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("recovery changed accepted work")
	}
	for _, damaged := range []string{"{damaged", "null", "false", "0", "[]"} {
		if err = os.WriteFile(path, []byte(damaged), 0600); err != nil {
			t.Fatal(err)
		}
		result := c.call("schedule", q)
		if !result.Has("error") {
			t.Fatalf("damaged record accepted: %s", damaged)
		}
		after, _ = os.ReadFile(path)
		if string(after) != damaged {
			t.Fatalf("damaged record overwritten: %s", damaged)
		}
	}
}
func TestAutonomyStaleCompletionCannotCloseANewerCycle(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	scope := New("kind", "generic", "userId", "clara", "intervalMs", 1000)
	entry := New("scope", scope, "directory", root, "canonicalUserId", "clara")
	schedule := func(command string, fields *Object) any {
		return c.ok("schedule", New("directory", root, "scope", scope, "command", command).Merge(fields))
	}
	schedule("begin", New("runId", "old", "now", 1000))
	observed := arr(c.ok("observe", New("entries", []any{entry}, "now", 1100)))
	obj(observed[0]).Set("completedAt", float64(1500))
	schedule("complete", New("now", 1500, "intervalMs", 1000))
	schedule("begin", New("runId", "new", "now", 2500))
	plan := obj(c.ok("plan", New("entries", observed, "now", 3000)))
	if plan.Get("entry") != nil {
		t.Fatal("stale completion admitted a new turn")
	}
	row := obj(schedule("read", nil))
	if obj(row.Get("cycle")).Get("runId") != "new" {
		t.Fatal("stale completion closed new cycle")
	}
	result := c.call("settle", New("entry", entry, "ran", true, "expectedRunId", "old", "completedAt", 1500))
	if !result.Has("error") {
		t.Fatal("settlement accepted stale cycle")
	}
	row = obj(schedule("read", nil))
	if obj(row.Get("cycle")).Get("runId") != "new" {
		t.Fatal("stale settlement closed new cycle")
	}
}
func TestAutonomyConcurrentRestInvocationsRemainDistinctAndDeduplicated(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	scope := New("kind", "generic", "userId", "clara")
	c.ok("schedule", New("directory", root, "scope", scope, "command", "begin", "runId", "cycle", "now", 1000))
	guard := c.guard
	var wg sync.WaitGroup
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for attempt := 0; attempt < 2; attempt++ {
				q := New("op", "autonomy", "action", "schedule", "directory", root, "scope", scope, "guard", guard, "command", "request", "runId", "cycle", "id", fmt.Sprint(i), "minutes", i+attempt)
				reply, err := Decode(requestTestReply(Encode(q)))
				if err != nil {
					t.Error(err)
					return
				}
				result := obj(obj(reply).Get("value"))
				if result.Has("error") || num(result.Get("value")) != float64(i) {
					t.Errorf("lost deduplication: %s", Encode(result))
				}
			}
		}(i)
	}
	wg.Wait()
	row := obj(c.ok("schedule", New("directory", root, "scope", scope, "command", "read")))
	if len(arr(obj(row.Get("cycle")).Get("requests"))) != 24 {
		t.Fatal("concurrent rest choices lost")
	}
}
func TestAutonomyTopicRetriesPreserveNewerFiles(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	path := filepath.Join(root, "garden.md")
	if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	before := c.ok("topic", New("command", "prepare", "directory", root, "name", "garden.md", "mutation", "delete"))
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	result := c.call("topic", New("command", "delete", "directory", root, "name", "garden.md", "before", before, "recovering", true))
	if !result.Has("error") {
		t.Fatal("retry deleted replacement")
	}
	content, _ := os.ReadFile(path)
	if string(content) != "replacement" {
		t.Fatal("replacement lost")
	}
}

func TestAutonomyDoesNotMoveAMismatchedConversation(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	fields := New("directory", root, "kind", "generic", "userId", "clara", "command", "ensure", "now", 1000)
	id := str(c.ok("session", fields))
	path := filepath.Join(root, id+".md")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	// A different filename declares this scope's identity. Selection must reject
	// it before archive-placement recovery can operate on any declared ID.
	if err = os.WriteFile(filepath.Join(root, "wrong.md"), data, 0600); err != nil {
		t.Fatal(err)
	}
	reply := c.call("session", fields)
	if !reply.Has("error") {
		t.Fatal("mismatched file admitted")
	}
	after, _ := os.ReadFile(path)
	if string(after) != string(data) {
		t.Fatal("mismatch changed canonical conversation")
	}
	if err = os.Remove(filepath.Join(root, "wrong.md")); err != nil {
		t.Fatal(err)
	}
	row, err := Read(root, id)
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(clone(row.Get("chat")))
	obj(obj(chat.Get("metadata")).Get("meta")).Set("deleted", true)
	if _, err = Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if reply = c.call("session", fields); !reply.Has("error") {
		t.Fatal("deleted autonomy conversation reused")
	}
}

func TestAutonomyDirectoryAliasesRetainTheSameSessionGuard(t *testing.T) {
	c := autonomyClient{t: t}
	root := t.TempDir()
	fields := New("directory", root, "kind", "generic", "userId", "clara", "command", "ensure", "now", 1000)
	id := str(c.ok("session", fields))
	path := filepath.Join(root, id+".md")
	if err := os.Rename(path, filepath.Join(t.TempDir(), "retained.md")); err != nil {
		t.Fatal(err)
	}
	fields.Set("directory", root+"/.")
	if reply := c.call("session", fields); !reply.Has("error") {
		t.Fatal("path spelling bypassed retained conversation identity")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("missing conversation replaced")
	}
}

func TestAutonomyRestAcceptsEquivalentInputsAndKeepsDefaults(t *testing.T) {
	for _, row := range []struct {
		input any
		want  float64
	}{
		{nil, 5}, {"", 5}, {"nonsense", 5}, {math.Inf(1), 5}, {math.NaN(), 5}, {"30", 30}, {float64(0), 0}, {float64(480), 480}, {float64(-3), 0}, {float64(900), 480}, {0.5, 0.5},
	} {
		if got := autonomyRest(row.input); got != row.want {
			t.Fatalf("Rest input %v produced %v, want %v", row.input, got, row.want)
		}
	}
}

func TestAutonomyRotationKeepsHistoryAndOnlyRotatesTheDueScope(t *testing.T) {
	for _, row := range []struct {
		name, kind, topic string
		elapsed           float64
		rotates           bool
	}{
		{"short generic", "generic", "", 5 * 60 * 60 * 1000, false},
		{"long generic", "generic", "", 5*60*60*1000 + 1, true},
		{"user reminder", "user", "", 7 * 24 * 60 * 60 * 1000, false},
		{"topic before age", "generic", "garden.md", 7*24*60*60*1000 - 1, false},
		{"topic at age", "generic", "garden.md", 7 * 24 * 60 * 60 * 1000, true},
	} {
		t.Run(row.name, func(t *testing.T) {
			c := &autonomyClient{t: t}
			root := t.TempDir()
			fields := New("command", "ensure", "directory", root, "kind", row.kind, "userId", "clara", "topicArchiveDays", 7, "now", 1000)
			if row.topic != "" {
				fields.Set("topic", row.topic)
			}
			first := str(c.ok("session", fields))
			inspectionEdit(t, root, first, func(chat *Object) {
				message := obj(clone(arr(testChat().Get("messages"))[0]))
				message.Set("session_id", first)
				chat.Set("messages", []any{message})
			})
			before, err := Read(root, first)
			if err != nil {
				t.Fatal(err)
			}
			messages := obj(before.Get("chat")).Get("messages")
			fields.Merge(New("lastCompletedAt", 1000, "now", 1000+row.elapsed))
			next := str(c.ok("session", fields))
			if (next != first) != row.rotates {
				t.Fatal("Wrong scope rotation", first, next)
			}
			previous, err := Read(root, first)
			if err != nil {
				t.Fatal(err)
			}
			if !j.DeepEqual(obj(previous.Get("chat")).Get("messages"), messages) {
				t.Fatal("Rotation rewrote retained history")
			}
			if row.rotates {
				fresh, err := Read(root, next)
				if err != nil {
					t.Fatal(err)
				}
				if obj(obj(previous.Get("chat")).Get("metadata")).Get("archived_at") == nil || len(arr(obj(fresh.Get("chat")).Get("messages"))) != 0 {
					t.Fatal("Rotation lost archival history or invented a handover")
				}
				fields.Set("now", 1001+row.elapsed)
				if c.ok("session", fields) != next {
					t.Fatal("Reopening rotated the fresh conversation again")
				}
			}
		})
	}
}

func TestAutonomyTopicsKeepPrivateExactFilesAndRejectTraversalAndSymlinks(t *testing.T) {
	c := &autonomyClient{t: t}
	root := t.TempDir()
	write := func(name, content string, create bool) {
		t.Helper()
		fields := New("directory", root, "name", name, "content", content, "create", create)
		before := c.ok("topic", fields.Copy().Merge(New("command", "prepare", "mutation", "write")))
		c.ok("topic", fields.Copy().Merge(New("command", "write", "before", before)))
	}
	body := "# Garden\n\nMy questions.\n\nSources I want to follow.\n"
	write("garden.md", body, true)
	if c.ok("topic", New("directory", root, "name", "garden.md", "command", "read")) != body {
		t.Fatal("Topic content changed")
	}
	info, err := os.Stat(filepath.Join(root, "garden.md"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("Topic lost private permissions", err)
	}
	if reply := c.call("topic", New("directory", root, "name", "garden.md", "command", "prepare", "mutation", "write", "create", true)); !reply.Has("error") {
		t.Fatal("Create overwrote a topic")
	}
	if reply := c.call("topic", New("directory", root, "name", "missing.md", "command", "prepare", "mutation", "write", "create", false)); !reply.Has("error") {
		t.Fatal("Edit created a missing topic")
	}
	write("garden.md", "", false)
	if c.ok("topic", New("directory", root, "name", "garden.md", "command", "read")) != "" {
		t.Fatal("Empty topic was lost")
	}
	write("κήπος.md", "Garden", true)
	outside := filepath.Join(t.TempDir(), "outside.md")
	if err := os.WriteFile(outside, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "folder.md"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notes.txt"), []byte("not a topic"), 0600); err != nil {
		t.Fatal(err)
	}
	if listing := c.ok("topic", New("directory", root, "command", "list")); !j.DeepEqual(listing, []any{"garden.md", "κήπος.md"}) {
		t.Fatal("Topic listing exposed nonregular files", listing)
	}
	for _, name := range []string{"../outside.md", "a/b.md", "a\\b.md", ".hidden.md", "garden.txt", "link.md", "folder.md"} {
		if reply := c.call("topic", New("directory", root, "name", name, "command", "read")); !reply.Has("error") {
			t.Fatal("Unsafe topic read accepted", name)
		}
	}
	for _, command := range []string{"read", "write", "delete"} {
		if reply := c.call("topic", New("directory", root, "name", "link.md", "command", command, "content", "changed")); !reply.Has("error") {
			t.Fatal("Symlink topic operation accepted", command)
		}
	}
	linked := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(root, linked); err != nil {
		t.Fatal(err)
	}
	if reply := c.call("topic", New("directory", linked, "command", "list")); !reply.Has("error") {
		t.Fatal("Symlinked topic directory accepted")
	}
	if data, err := os.ReadFile(outside); err != nil || string(data) != "private" {
		t.Fatal("Unrelated file changed", err)
	}
	for index, want := range []bool{true, false} {
		fields := New("directory", root, "name", "garden.md", "mutation", "delete")
		before := c.ok("topic", fields.Copy().Merge(New("command", "prepare")))
		if got := c.ok("topic", fields.Copy().Merge(New("command", "delete", "before", before))); got != want {
			t.Fatal("Topic deletion changed", index, got)
		}
	}
}
