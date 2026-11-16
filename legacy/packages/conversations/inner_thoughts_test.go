package conversations

import (
	"os"
	"path/filepath"
	"testing"
)

func thoughtFixture(t *testing.T) (*autonomyClient, *Object, string) {
	t.Helper()
	base := t.TempDir()
	root, private := filepath.Join(base, "user-1", "chats"), filepath.Join(base, "clara", "chats")
	chat := testChat()
	message := obj(arr(chat.Get("messages"))[0])
	message.Set("role", "assistant")
	message.Set("content", New("version", float64(1), "parts", []any{New("type", "tool_call", "id", "sc_test", "name", "inner_thought_start", "args", New("content", "A directed thought α🐶"))}))
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	c := &autonomyClient{t: t}
	fields := New("directory", private, "sourceDirectory", root, "userId", "user-1", "sessionId", "chat", "messageId", float64(1), "invocationId", "run:sc_test", "content", "A directed thought α🐶", "now", float64(1700000000000))
	c.ok("thought", fields.Copy().Merge(New("command", "prepare-start")))
	id := str(c.ok("thought", fields.Copy().Merge(New("command", "start"))))
	return c, fields, id
}

func TestThoughtCompletionIsIdempotentAndCannotSettleAnotherRun(t *testing.T) {
	c, fields, id := thoughtFixture(t)
	root := str(fields.Get("directory"))
	base := New("directory", root, "id", id, "now", float64(1700000000100))
	before := c.ok("thought", base.Copy().Merge(New("command", "state")))
	c.ok("thought", base.Copy().Merge(New("command", "update", "patch", New("lastRunId", "current"))))
	completion := base.Copy().Merge(New("command", "completion", "runId", "current", "status", "error", "text", "", "hasTools", false, "previous", before))
	c.ok("thought", completion)
	path, err := Path(root, id)
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	c.ok("thought", completion)
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(accepted) != string(after) {
		t.Fatalf("Repeated completion changed its receipt or counters\nbefore %s\nafter %s", accepted, after)
	}
	state := obj(c.ok("thought", base.Copy().Merge(New("command", "state"))))
	if state.Get("failures") != float64(1) || state.Get("repetitions") != float64(1) {
		t.Fatalf("wrong completion: %s", Encode(state))
	}
	c.ok("thought", base.Copy().Merge(New("command", "update", "patch", New("lastRunId", "newer"))))
	c.ok("thought", completion)
	state = obj(c.ok("thought", base.Copy().Merge(New("command", "state"))))
	if state.Get("lastRunId") != "newer" || state.Get("failures") != float64(1) {
		t.Fatalf("old completion changed newer run: %s", Encode(state))
	}
}

func TestThoughtUnderstandsEquivalentNumericIDsAndCounters(t *testing.T) {
	c, fields, id := thoughtFixture(t)
	if c.ok("thought", fields.Copy().Merge(New("command", "start", "messageId", "1"))) != id {
		t.Fatal("Equivalent message identity created different private work")
	}
	base := New("directory", fields.Get("directory"), "id", id, "now", float64(1700000001000))
	c.ok("thought", base.Copy().Merge(New("command", "update", "patch", New("failures", "2", "repetitions", "1", "lastRunId", "same-run"))))
	previous := c.ok("thought", base.Copy().Merge(New("command", "state")))
	c.ok("thought", base.Copy().Merge(New("command", "completion", "previous", previous, "runId", "same-run", "status", "error", "text", "", "hasTools", false)))
	state := obj(c.ok("thought", base.Copy().Merge(New("command", "state"))))
	if state.Get("failures") != float64(3) || state.Get("repetitions") != float64(2) || state.Get("status") != "paused" {
		t.Fatalf("Equivalent counters were rejected or miscounted: %s", Encode(state))
	}
}

func TestThoughtCompletionReplayCannotUndoResume(t *testing.T) {
	c, fields, id := thoughtFixture(t)
	base := New("directory", fields.Get("directory"), "sourceDirectory", fields.Get("sourceDirectory"), "id", id, "now", float64(1700000001000))
	c.ok("thought", base.Copy().Merge(New("command", "update", "patch", New("lastRunId", "current", "failures", float64(2), "repetitions", float64(2)))))
	previous := c.ok("thought", base.Copy().Merge(New("command", "state")))
	completion := base.Copy().Merge(New("command", "completion", "previous", previous, "runId", "current", "status", "error", "text", "", "hasTools", false))
	c.ok("thought", completion)
	c.ok("thought", base.Copy().Merge(New("command", "resume")))
	// Its completion was accepted before the resume, but the lost reply can be
	// retried after that newer intent. The run ID has not changed yet.
	c.ok("thought", completion)
	state := obj(c.ok("thought", base.Copy().Merge(New("command", "state"))))
	if state.Get("status") != "active" || thoughtNumber(state.Get("failures")) != 0 || thoughtNumber(state.Get("repetitions")) != 0 || state.Has("pauseReason") {
		t.Fatalf("An old completion undid an accepted resume: %s", Encode(state))
	}
}

func TestThoughtCandidatesIsolateDamagedPrivateAndSourceConversations(t *testing.T) {
	c, fields, id := thoughtFixture(t)
	root := str(fields.Get("directory"))
	if err := os.WriteFile(filepath.Join(root, "damaged.md"), []byte("unreadable preserved data"), 0600); err != nil {
		t.Fatal(err)
	}
	rows := arr(c.ok("thought", New("directory", root, "command", "candidates")))
	if len(rows) != 1 || rows[0] != id {
		t.Fatalf("healthy thought lost: %s", Encode(rows))
	}
	sourcePath, err := Path(str(fields.Get("sourceDirectory")), "chat")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(sourcePath, []byte("source needs repair"), 0600); err != nil {
		t.Fatal(err)
	}
	reply := c.call("thought", New("directory", root, "sourceDirectory", fields.Get("sourceDirectory"), "id", id, "command", "prepare"))
	if !reply.Has("error") || reply.Get("storage") != true {
		t.Fatalf("unavailable source became deletion: %s", Encode(reply))
	}
	state := obj(c.ok("thought", New("directory", root, "id", id, "command", "state")))
	if state.Get("status") != "active" {
		t.Fatal("damaged source archived accepted private work")
	}
}

func TestThoughtPendingUsesCanonicalQueueAndUndeliveredJobs(t *testing.T) {
	root := jobTestRoot(t)
	facts := New("sessionId", "chat", "runStatus", "done")
	if jobTestValue(t, root, "thoughtPending", facts) != false {
		t.Fatal("idle private work reported busy")
	}
	if jobTestValue(t, root, "thoughtPending", New("sessionId", "chat", "runStatus", "running")) != true {
		t.Fatal("live execution ignored")
	}
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	if jobTestValue(t, root, "thoughtPending", facts) != true {
		t.Fatal("queued job ignored")
	}
	jobTestValue(t, root, "finish", job.Get("id"), "succeeded", New("ok", true, "text", "Completed once"))
	if jobTestValue(t, root, "thoughtPending", facts) != true {
		t.Fatal("undelivered completion ignored")
	}
	jobTestValue(t, root, "markDelivered", job.Get("id"))
	if jobTestValue(t, root, "thoughtPending", facts) != false {
		t.Fatal("retired delivered work still blocks continuation")
	}
	directory := filepath.Join(filepath.Dir(root), "chats")
	row, err := Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(clone(row.Get("chat")))
	chat.Ensure("state").Set("queue", New("1", New("id", float64(1), "request_id", "queued-input", "status", "queued", "options", "{}", "message_id", nil, "run_id", nil, "error", nil, "created_at", float64(1700000000000), "content", string(Encode(New("version", float64(1), "parts", []any{New("type", "text", "text", "Queued input")}))))))
	if _, err = Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if jobTestValue(t, root, "thoughtPending", facts) != true {
		t.Fatal("canonical queued input ignored")
	}
	row, err = Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(clone(row.Get("chat")))
	obj(obj(obj(chat.Get("state")).Get("queue")).Get("1")).Set("message_id", "1")
	if _, err = Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if jobTestValue(t, root, "thoughtPending", facts) != true {
		t.Fatal("private work must also wait for a queued input that already has a message")
	}
}

func TestThoughtCandidatesIsolateDuplicateIdentity(t *testing.T) {
	c, fields, id := thoughtFixture(t)
	root := str(fields.Get("directory"))
	row, err := Read(root, id)
	if err != nil {
		t.Fatal(err)
	}
	duplicate := obj(clone(row.Get("chat")))
	obj(duplicate.Get("metadata")).Set("id", "duplicate")
	for _, message := range arr(duplicate.Get("messages")) {
		obj(message).Set("session_id", "duplicate")
	}
	if _, err = Write(root, duplicate, true, "", ""); err != nil {
		t.Fatal(err)
	}
	path, err := Path(root, "duplicate")
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "archived", "duplicate.md")
	if err = os.MkdirAll(filepath.Dir(other), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(other, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"candidates", "list"} {
		rows := arr(c.ok("thought", New("directory", root, "command", command)))
		if len(rows) != 1 || command == "candidates" && rows[0] != id || command == "list" && obj(rows[0]).Get("id") != id {
			t.Fatalf("Duplicate identity blocked healthy work: %s", Encode(rows))
		}
	}
	for _, preserved := range []string{path, other} {
		after, err := os.ReadFile(preserved)
		if err != nil || string(after) != string(data) {
			t.Fatalf("Ambiguous conversation was not preserved: %s, %v", preserved, err)
		}
	}
	if _, err = Files(root); err == nil {
		t.Fatal("Strict public listing accepted duplicate identity")
	}
}
