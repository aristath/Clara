package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestChatTitleRulesFromTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/mutation-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, value := range arr(obj(fixture).Get("cases")) {
		row := obj(value)
		if row.Get("name") != "title-rules" {
			continue
		}
		for _, value := range arr(obj(arr(row.Get("steps"))[0]).Get("result")) {
			vector := obj(value)
			for _, pair := range [][2]string{{"fallback", "fallback"}, {"clean", "generated"}, {"wait", "wait"}} {
				text := str(vector.Get("text"))
				var got any
				switch pair[0] {
				case "fallback":
					got = fallbackChatTitle(text)
				case "clean":
					got = generatedChatTitle(text)
				case "wait":
					got = waitForChatTitle(text)
				}
				if !j.DeepEqual(got, vector.Get(pair[1])) {
					t.Fatalf("%s(%s): got %s, want %s", pair[0], quote(str(vector.Get("text"))), Encode(got), Encode(vector.Get(pair[1])))
				}
				count++
			}
		}
	}
	if count != 42 {
		t.Fatalf("Expected all 42 captured title decisions; checked %d", count)
	}
}

func mutationFrame(t *testing.T, directory, command string) *Object {
	t.Helper()
	row, err := Read(directory, "chat")
	if err != nil {
		t.Fatal(err)
	}
	return New("directory", directory, "sessionId", "chat", "command", command, "now", 12000, "observed", row.Get("fingerprint"))
}

func TestMutationsConfirmLostRepliesWithoutRepeatingPublication(t *testing.T) {
	for _, command := range []string{"session-update", "append", "replace", "clear", "delete", "reaction", "title-generated"} {
		t.Run(command, func(t *testing.T) {
			root := chatRunTestRoot(t)
			if strings.HasPrefix(command, "title-") {
				row, _ := Read(root, "chat")
				chat := obj(row.Get("chat"))
				obj(chat.Get("metadata")).Set("name_source", "pending")
				if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
			}
			q := mutationFrame(t, root, command).Merge(New("requestId", "append-receipt", "intentId", "replace-receipt", "role", "assistant", "content", "Saved answer", "changes", New("name", "Renamed"), "messages", []any{New("role", "user", "content", "New history")}, "messageId", 1, "type", "heart", "text", "Useful title"))
			c := autonomyClient{t: t}
			first := obj(c.ok("mutation", q))
			var saved []byte
			if command != "delete" {
				saved = chatRunTestBytes(t, root)
			}
			q.Set("recovering", true)
			// A fresh client carries only Core's directory observations and the same intent.
			fresh := autonomyClient{t: t, guard: c.guard}
			replayed := obj(fresh.ok("mutation", q))
			if command == "delete" {
				if _, err := os.Stat(filepath.Join(root, "chat.md")); !os.IsNotExist(err) {
					t.Fatal("delete replay recreated file")
				}
				return
			}
			if !j.DeepEqual(first.Get("value"), replayed.Get("value")) || string(saved) != string(chatRunTestBytes(t, root)) || len(arr(replayed.Get("changed"))) != 1 {
				t.Fatalf("%s replay changed the publication or lost its result: %s -> %s", command, Encode(first), Encode(replayed))
			}
		})
	}
}

func TestMutationCreateReplayPreservesLaterRenameAndCannotRecreateDeletedID(t *testing.T) {
	root := t.TempDir()
	c := autonomyClient{t: t}
	q := New("directory", root, "sessionId", "chat", "command", "create", "name", "Original", "now", 10000)
	c.ok("mutation", q)
	c.ok("mutation", mutationFrame(t, root, "session-update").Merge(New("changes", New("name", "Manual rename"))))
	saved := chatRunTestBytes(t, root)
	q.Set("recovering", true)
	c.ok("mutation", q)
	if string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("create replay restored an old name")
	}
	c.ok("mutation", mutationFrame(t, root, "delete"))
	if !c.call("mutation", q).Has("error") {
		t.Fatal("create replay recreated a deleted conversation")
	}
	if _, err := os.Stat(filepath.Join(root, "chat.md")); !os.IsNotExist(err) {
		t.Fatal("deleted file survived")
	}
}

func TestTitleRepairReplayRetainsCountAndManualRename(t *testing.T) {
	root := chatRunTestRoot(t)
	row, _ := Read(root, "chat")
	chat := obj(row.Get("chat"))
	obj(chat.Get("metadata")).Set("name_source", "pending")
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	targets := obj(c.ok("mutation", New("directory", root, "command", "title-repairs"))).Get("value")
	q := New("directory", root, "command", "repair-titles", "targets", targets)
	first := obj(c.ok("mutation", q))
	saved := chatRunTestBytes(t, root)
	q.Set("recovering", true)
	replay := obj(c.ok("mutation", q))
	if !j.DeepEqual(first, replay) || first.Get("value") != float64(1) || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("lost title repair reply lost its count or repeated publication")
	}
	c.ok("mutation", mutationFrame(t, root, "session-update").Merge(New("changes", New("name", "Manual"))))
	saved = chatRunTestBytes(t, root)
	if obj(c.ok("mutation", q)).Get("value") != float64(0) || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("repair replay overwrote a manual rename")
	}
}

func TestListeningTransferFailureRetriesForwardWithoutRollback(t *testing.T) {
	root := chatRunTestRoot(t)
	other := testChat()
	obj(other.Get("metadata")).Set("id", "other")
	obj(obj(other.Get("metadata")).Get("meta")).Set("listening_mode", "wake")
	other.Set("messages", []any{})
	if _, err := Write(root, other, true, "", ""); err != nil {
		t.Fatal(err)
	}
	stale, _ := Read(root, "chat")
	newer := obj(clone(stale.Get("chat")))
	obj(newer.Get("metadata")).Set("name", "Concurrent rename")
	if _, err := Write(root, newer, false, "", str(stale.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	q := New("directory", root, "sessionId", "chat", "command", "session-update", "now", 12000, "changes", New("listening_mode", "always-on"))
	a := &autonomyRequest{q: q, guard: New("directories", New(), "files", New())}
	if _, err := a.mutationMetadata(root, stale, obj(clone(stale.Get("chat")))); err == nil {
		t.Fatal("stale target publication unexpectedly succeeded")
	}
	row, _ := Read(root, "other")
	if obj(obj(obj(row.Get("chat")).Get("metadata")).Get("meta")).Get("listening_mode") != "disabled" {
		t.Fatal("other listener was restored after target publication failed")
	}
	c := autonomyClient{t: t, guard: a.guard}
	c.ok("mutation", q)
	row, _ = Read(root, "chat")
	metadata := obj(obj(row.Get("chat")).Get("metadata"))
	if metadata.Get("name") != "Concurrent rename" || obj(metadata.Get("meta")).Get("listening_mode") != "always-on" {
		t.Fatal("forward retry lost concurrent metadata or failed to select target")
	}
}

func TestHistoryRemovalPreservesAcceptedActionsAndAllowsCancellation(t *testing.T) {
	for _, command := range []string{"replace", "clear"} {
		t.Run(command, func(t *testing.T) {
			root := chatRunTestRoot(t)
			c := autonomyClient{t: t}
			frame := chatRunTestFrame(t, &c, root)
			row, _ := Read(root, "chat")
			chat := obj(row.Get("chat"))
			actions := New()
			for _, status := range []string{"queued", "running", "pending", "succeeded"} {
				actions.Set(status, New("meta", New("id", status, "status", status, "revision", 3, "owner", New("runId", "run"), "callId", status), "payloads", New("args.json", New("revision", 0, "value", New("input", status)), "result.json", New("revision", 1, "value", New("output", "Accepted "+status)))))
			}
			messageByID(chat, float64(1)).Set("actions", actions)
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			q := mutationFrame(t, root, command).Merge(New("messages", []any{}, "intentId", "edit"))
			c.ok("mutation", q)
			row, _ = Read(root, "chat")
			saved := obj(row.Get("chat"))
			for _, status := range actions.Keys() {
				action := obj(obj(saved.Get("actions")).Get(status))
				if !j.DeepEqual(action.Get("payloads"), obj(actions.Get(status)).Get("payloads")) || obj(action.Get("meta")).Get("status") != status {
					t.Fatalf("lost accepted %s payload/status", status)
				}
				if status != "succeeded" && !truth(obj(action.Get("meta")).Get("cancelRequested")) {
					t.Fatalf("pending %s was not marked for cancellation", status)
				}
			}
			frame.Merge(New("command", "finish", "status", "cancelled", "events", []any{New("type", "text", "text", "Discarded late text")}))
			result := obj(c.ok("chatRun", frame))
			if result.Get("status") != "cancelled" || result.Get("published") != false {
				t.Fatal("explicit history removal could not finish cancellation")
			}
			snapshot := chatRunTestBytes(t, root)
			c.ok("chatRun", frame)
			if string(snapshot) != string(chatRunTestBytes(t, root)) || strings.Contains(string(snapshot), "Discarded late text") {
				t.Fatal("cancellation replay changed or recreated removed history")
			}
		})
	}
}

func TestHistoryRecoveryDoesNotMistakeUnchangedRowsForCompletedCleanup(t *testing.T) {
	for _, command := range []string{"replace", "clear", "delete"} {
		t.Run(command, func(t *testing.T) {
			root := chatRunTestRoot(t)
			row, _ := Read(root, "chat")
			chat := obj(row.Get("chat"))
			chat.Set("messages", []any{})
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			q := mutationFrame(t, root, command).Merge(New("messages", []any{}, "intentId", "unpublished", "recovering", true))
			row, _ = Read(root, "chat")
			chat = obj(row.Get("chat"))
			obj(chat.Get("metadata")).Set("name", "A concurrent edit")
			chat.Set("actions", New("accepted", New("meta", New("id", "accepted", "status", "queued", "owner", New("runId", "accepted-run"), "callId", "call"), "payloads", New("args.json", New("revision", 0, "value", New("input", "Retain me"))))))
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			saved := chatRunTestBytes(t, root)
			c := autonomyClient{t: t}
			if result := c.call("mutation", q); !result.Has("error") || !truth(result.Get("conflict")) || string(saved) != string(chatRunTestBytes(t, root)) {
				t.Fatalf("unpublished cleanup was reported as completed: %s", Encode(result))
			}
		})
	}
}

func TestReactionLookupIsolatesDamageWithoutReportingUnknownMessagesAsAbsent(t *testing.T) {
	root := chatRunTestRoot(t)
	broken := filepath.Join(root, "broken.md")
	if err := os.WriteFile(broken, []byte("incomplete edit"), 0600); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	target := obj(obj(c.ok("mutation", New("directory", root, "command", "reaction-target", "messageId", 1))).Get("value"))
	if target.Get("sessionId") != "chat" || str(target.Get("observed")) == "" {
		t.Fatal("healthy reaction lookup was blocked")
	}
	q := New("directory", root, "command", "reaction", "messageId", 1, "type", "heart", "now", 12000).Merge(target)
	c.ok("mutation", q)
	if got := obj(obj(c.ok("mutation", New("directory", root, "command", "reaction-read", "messageId", 1))).Get("value")); got.Get("type") != "heart" {
		t.Fatal("healthy reaction was lost")
	}
	for _, command := range []string{"reaction-read", "reaction-target"} {
		result := c.call("mutation", New("directory", root, "command", command, "messageId", 999))
		if !result.Has("error") || !truth(result.Get("storage")) {
			t.Fatalf("incomplete lookup reported successful absence: %s", Encode(result))
		}
	}
	row, _ := Read(root, "chat")
	q.Set("observed", row.Get("fingerprint"))
	path, _ := Path(root, "chat")
	if err := os.Rename(path, path+".unavailable"); err != nil {
		t.Fatal(err)
	}
	if result := c.call("mutation", q); !result.Has("error") || !truth(result.Get("storage")) {
		t.Fatal("known unavailable source was reported as absent")
	}
	if err := os.Rename(path+".unavailable", path); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(broken)
	if string(data) != "incomplete edit" {
		t.Fatal("lookup overwrote damaged source")
	}
}

func TestListeningTransferIsolatesKnownInactiveDamagedHistory(t *testing.T) {
	root := chatRunTestRoot(t)
	path := filepath.Join(root, "broken.md")
	metadata := New("format", 2, "id", "broken", "name", "Broken", "name_source", "manual", "created_at", "1970-01-01T00:00:01Z", "updated_at", "1970-01-01T00:00:01Z", "agent_id", nil, "archived_at", nil, "meta", New())
	writeBroken := func() []byte {
		data := []byte("<!-- clara:chat -->\n" + string(Encode(metadata)) + "\n\n<!-- clara:message -->\n{broken\n")
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		return data
	}
	initial := writeBroken()
	c := autonomyClient{t: t}
	c.ok("mutation", mutationFrame(t, root, "session-update").Merge(New("changes", New("listening_mode", "wake"))))
	data, _ := os.ReadFile(path)
	if string(data) != string(initial) {
		t.Fatal("focus selection rewrote damaged inactive history")
	}
	obj(metadata.Get("meta")).Set("listening_mode", "always-on")
	initial = writeBroken()
	saved := chatRunTestBytes(t, root)
	if !c.call("mutation", mutationFrame(t, root, "session-update").Merge(New("changes", New("listening_mode", "always-on")))).Has("error") || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("focus selection ignored a possibly active damaged listener")
	}
	c.ok("mutation", mutationFrame(t, root, "session-update").Merge(New("changes", New("name", "Healthy edits continue"))))
	data, _ = os.ReadFile(path)
	if string(data) != string(initial) {
		t.Fatal("healthy metadata edit rewrote damaged listener")
	}
}

func TestHistoryReplayRetainsNewInputAtTheSameTimestamp(t *testing.T) {
	for _, command := range []string{"replace", "clear"} {
		t.Run(command, func(t *testing.T) {
			root := chatRunTestRoot(t)
			c := autonomyClient{t: t}
			accept := func(request string) {
				c.ok("queue", New("command", "accept", "directory", root, "sessionId", "chat", "requestId", request, "content", `"Accepted input"`, "options", "{}", "now", 12000))
			}
			accept("before")
			target := obj(obj(c.ok("mutation", New("directory", root, "sessionId", "chat", "command", "history-target"))).Get("value"))
			q := New("directory", root, "sessionId", "chat", "command", command, "now", 12000, "messages", []any{}, "intentId", "history-edit").Merge(target)
			c.ok("mutation", q)
			accept("after")
			saved := chatRunTestBytes(t, root)
			q.Set("recovering", true)
			c.ok("mutation", q)
			if string(saved) != string(chatRunTestBytes(t, root)) {
				t.Fatal("replay republished history or invalidated newer input")
			}
			row, _ := Read(root, "chat")
			rows, _ := queueRows(obj(row.Get("chat")))
			found := false
			for _, row := range rows {
				if row.Get("request_id") == "after" {
					found = row.Get("status") == "queued"
				}
			}
			if !found {
				t.Fatal("new accepted input did not remain runnable")
			}
		})
	}
}

func TestHistoryReplayCannotAcknowledgeAnUnpublishedQueueBoundary(t *testing.T) {
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	c.ok("mutation", mutationFrame(t, root, "clear"))
	c.ok("queue", New("command", "accept", "directory", root, "sessionId", "chat", "requestId", "not-discarded", "content", `"Accepted before the edit"`, "options", "{}", "now", 12000))
	target := obj(obj(c.ok("mutation", New("directory", root, "sessionId", "chat", "command", "history-target"))).Get("value"))
	q := New("directory", root, "sessionId", "chat", "command", "clear", "now", 12000, "recovering", true).Merge(target)
	// The edit never published. An unrelated metadata write changed its source
	// while the already-empty history and an older cutoff still look identical.
	c.ok("mutation", mutationFrame(t, root, "session-update").Merge(New("changes", New("name", "Concurrent rename"))))
	saved := chatRunTestBytes(t, root)
	result := c.call("mutation", q)
	if !result.Has("error") || !truth(result.Get("conflict")) || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("an unpublished edit was acknowledged without invalidating its original queue boundary")
	}
}

func TestHistoryRemovalDoesNotRepeatCancellationAndDropsObsoletePendingEvents(t *testing.T) {
	root := chatRunTestRoot(t)
	row, _ := Read(root, "chat")
	chat := obj(row.Get("chat"))
	action := func(id string, event any) *Object {
		return New("meta", New("id", id, "status", "pending", "cancelRequested", true, "revision", 5, "event", event), "payloads", New("args.json", New("revision", 0, "value", New())))
	}
	chat.Set("actions", New("root", action("root", New("id", "obsolete"))))
	messageByID(chat, float64(1)).Set("actions", New("message", action("message", nil)))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	c.ok("mutation", mutationFrame(t, root, "clear"))
	row, _ = Read(root, "chat")
	actions := obj(obj(row.Get("chat")).Get("actions"))
	if meta := obj(obj(actions.Get("message")).Get("meta")); meta.Get("revision") != float64(5) {
		t.Fatal("history removal repeated an existing cancellation request")
	}
	if meta := obj(obj(actions.Get("root")).Get("meta")); meta.Get("event") != nil || meta.Get("revision") != float64(6) {
		t.Fatal("obsolete pending event survived history removal")
	}
}

func TestHistoryReplayPreservesSessionWorkWithoutAMessageBinding(t *testing.T) {
	for _, command := range []string{"replace", "clear"} {
		t.Run(command, func(t *testing.T) {
			root := chatRunTestRoot(t)
			row, _ := Read(root, "chat")
			chat := obj(row.Get("chat"))
			chat.Set("actions", New("session-work", New("meta", New("id", "session-work", "status", "queued", "cancelRequested", false, "owner", New("runId", "other-run")), "payloads", New("args.json", New("revision", 0, "value", New("retained", true))))))
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			q := mutationFrame(t, root, command).Merge(New("messages", []any{}, "intentId", "edit"))
			c := autonomyClient{t: t}
			c.ok("mutation", q)
			saved := chatRunTestBytes(t, root)
			q.Set("recovering", true)
			c.ok("mutation", q)
			if string(saved) != string(chatRunTestBytes(t, root)) {
				t.Fatal("history replay changed independent session work")
			}
			row, _ = Read(root, "chat")
			meta := obj(obj(obj(obj(row.Get("chat")).Get("actions")).Get("session-work")).Get("meta"))
			if truth(meta.Get("cancelRequested")) != (command == "clear") {
				t.Fatal("message replacement cancelled unbound session work, or clear failed to cancel it")
			}
		})
	}
}

func TestHistoryCleanupPreservesTheRunOwnedByARetainedAssistant(t *testing.T) {
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	frame := chatRunTestFrame(t, &c, root)
	frame.Merge(New("command", "finish", "status", "done", "events", []any{New("type", "text", "text", "Retained answer")}))
	c.ok("chatRun", frame)
	row, _ := Read(root, "chat")
	run := clone(obj(obj(obj(row.Get("chat")).Get("state")).Get("runs")).Get("run"))
	late := obj(obj(c.ok("mutation", mutationFrame(t, root, "append").Merge(New("role", "user", "content", "Later input in the same second", "requestId", "later", "now", 10001)))).Get("value"))
	q := mutationFrame(t, root, "replace").Merge(New("intentId", "retain-run", "expectedLastMessageId", late.Get("id"), "messages", []any{New("id", 1, "role", "user"), New("id", frame.Get("messageId"), "role", "assistant")}))
	c.ok("mutation", q)
	row, _ = Read(root, "chat")
	if saved := obj(obj(obj(row.Get("chat")).Get("state")).Get("runs")).Get("run"); !j.DeepEqual(run, saved) {
		t.Fatalf("removing a later message erased the retained run: %s -> %s", Encode(run), Encode(saved))
	}
}

func TestHistoryReplayDoesNotAcknowledgeAnUnreadableCutoff(t *testing.T) {
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	q := mutationFrame(t, root, "clear")
	c.ok("mutation", q)
	row, _ := Read(root, "chat")
	chat := obj(row.Get("chat"))
	obj(obj(chat.Get("metadata")).Get("meta")).Set("history_queue_cutoff", "unreadable")
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	saved := chatRunTestBytes(t, root)
	q.Set("recovering", true)
	if result := c.call("mutation", q); !result.Has("error") || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("damaged cutoff was treated as completed empty history")
	}
}
