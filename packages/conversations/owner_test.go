package conversations

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestOwnerReplacementRetainsOriginalDirectoryAndDeletedIdentity(t *testing.T) {
	root, _ := readStateFixture(t)
	owner := &Owner{}
	pending := New("op", "autonomy", "action", "read-state", "command", "pending", "directory", root, "sessionId", "chat")
	reply := owner.Call(pending, nil)
	if obj(reply.Get("value")).Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	checkpoint := owner.Checkpoint()
	moved := root + "-away"
	if err := os.Rename(root, moved); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(moved, root)
	replacement := &Owner{}
	reply = replacement.Call(pending, checkpoint)
	if obj(reply.Get("value")).Get("storage") != true {
		t.Fatalf("missing known source became empty: %s", Encode(reply))
	}
	if err := os.Rename(moved, root); err != nil {
		t.Fatal(err)
	}
	target := replacement.Call(New("op", "autonomy", "action", "mutation", "command", "history-target", "directory", root, "sessionId", "chat", "deleting", true), nil)
	fields := obj(obj(target.Get("value")).Get("value"))
	observation := obj(fields.Get("value"))
	q := New("op", "autonomy", "action", "mutation", "command", "delete", "directory", root, "sessionId", "chat", "now", float64(10000)).Merge(observation)
	reply = replacement.Call(q, nil)
	if obj(reply.Get("value")).Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	replacement.Call(pending, checkpoint)
	known := obj(obj(replacement.Checkpoint().Get("guard")).Get("files"))
	if known.Get(filepath.Join(root, "chat.md")) == nil {
		t.Fatal("stale client checkpoint discarded deleted identity")
	}
	if num(replacement.Checkpoint().Get("version")) <= num(checkpoint.Get("version")) {
		t.Fatal("replacement checkpoint clock moved backwards")
	}
}

func TestOwnerRawCallsCannotRecreateKnownUnavailableChatStorage(t *testing.T) {
	root, _ := readStateFixture(t)
	owner := &Owner{}
	if reply := owner.Call(New("op", "read", "directory", root, "id", "chat"), nil); reply.Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	checkpoint := owner.Checkpoint()
	if err := os.Rename(root, root+"-held"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(root+"-held", root)
	replacement := &Owner{}
	for _, q := range []*Object{
		New("op", "root", "directory", root, "create", true),
		New("op", "read", "directory", root, "id", "chat"),
	} {
		reply := replacement.Call(q, checkpoint)
		if !reply.Has("error") || reply.Get("storage") != true {
			t.Fatalf("missing known store became empty: %s", Encode(reply))
		}
		if _, err := os.Stat(root); !os.IsNotExist(err) {
			t.Fatal("raw request recreated unavailable storage", err)
		}
	}
	if err := os.Rename(root+"-held", root); err != nil {
		t.Fatal(err)
	}
	if reply := replacement.Call(New("op", "read", "directory", root, "id", "chat"), nil); reply.Has("error") || reply.Get("value") == nil {
		t.Fatal("restored storage did not recover", string(Encode(reply)))
	}
}

func TestOwnerSerializesRawAllocatorAlongsideNativeTransitions(t *testing.T) {
	root := t.TempDir()
	owner := &Owner{}
	values := make(chan float64, 100)
	var group sync.WaitGroup
	for i := 0; i < 100; i++ {
		group.Add(1)
		go func() {
			defer group.Done()

			if i%2 == 0 {
				// Background work enters the native boundary without the HTTP owner's lock.
				reply := obj(autonomy(New("op", "autonomy", "action", "notification", "command", "post", "directory", root, "message", "A notice", "key", fmt.Sprint(i), "now", float64(10000+i))))
				if reply.Has("error") {
					t.Errorf("background publication: %s", Encode(reply))
				}
				values <- num(obj(reply.Get("value")).Get("messageId"))
			} else {
				reply := owner.Call(New("op", "next-id", "directory", root), nil)
				values <- num(reply.Get("value"))
			}
		}()
	}
	group.Wait()
	close(values)
	seen := map[float64]bool{}
	for id := range values {
		if id <= 0 || seen[id] {
			t.Fatalf("allocator returned duplicate/invalid ID %v", id)
		}
		seen[id] = true
	}
}

func TestOwnerGrantsFollowExecutionHostAndIgnoreDelayedUnlocks(t *testing.T) {
	owner := &Owner{}
	call := func(command string, fields *Object) any {
		t.Helper()
		reply := owner.Call(New("op", "access", "command", command, "userId", "user-1", "sessionId", "chat", "executionHost", "live-host").Merge(fields), nil)
		if reply.Get("error") != nil {
			t.Fatal(string(Encode(reply)))
		}
		return reply.Get("value")
	}
	first := obj(call("begin", New("change", "unlock")))
	call("finish", New("slot", first.Get("slot"), "result", New("grant", true)))
	if len(arr(call("list", nil))) != 1 {
		t.Fatal("foreground unlock missing")
	}
	replacement := &Owner{}
	replacement.Observe(owner.Checkpoint())
	reply := replacement.Call(New("op", "access", "command", "list", "userId", "user-1", "executionHost", "live-host"), nil)
	if len(arr(reply.Get("value"))) != 1 {
		t.Fatal("Go-only replacement lost live grants")
	}
	// A late accepted unlock cannot undo a more recent explicit lock.
	newer := obj(call("begin", New("change", "unlock")))
	call("begin", New("change", "lock"))
	call("finish", New("slot", newer.Get("slot"), "result", New("grant", true)))
	if len(arr(call("list", nil))) != 0 {
		t.Fatal("delayed unlock defeated explicit lock")
	}
	for _, completion := range []*Object{New("failed", true), New("background", true)} {
		pending := obj(call("begin", New("change", "unlock")))
		call("finish", New("slot", pending.Get("slot"), "result", New("grant", true)).Merge(completion))
		if len(arr(call("list", nil))) != 0 {
			t.Fatal("failed/background unlock granted foreground access")
		}
	}
	older := obj(call("begin", New("change", "private")))
	newer = obj(call("begin", New("change", "unlock")))
	call("finish", New("slot", newer.Get("slot"), "result", New("grant", true)))
	call("finish", New("slot", older.Get("slot"), "result", New("grant", false), "background", true))
	if len(arr(call("list", nil))) != 1 {
		t.Fatal("older privacy confirmation revoked newer foreground grant")
	}
	if grants := owner.Call(New("op", "access", "command", "list", "userId", "another-user", "executionHost", "live-host"), nil); len(arr(grants.Get("value"))) != 0 {
		t.Fatal("unlock grant crossed profiles")
	}
	first = obj(call("begin", New("change", "unlock")))
	call("finish", New("slot", first.Get("slot"), "result", New("grant", true)))
	previousHost := owner.Checkpoint()
	reply = owner.Call(New("op", "access", "command", "list", "userId", "user-1", "executionHost", "new-host"), nil)
	if len(arr(reply.Get("value"))) != 0 {
		t.Fatal("new execution host inherited previous process grants")
	}
	owner.Observe(previousHost)
	if len(arr(owner.Call(New("op", "access", "command", "list", "userId", "user-1"), nil).Get("value"))) != 0 {
		t.Fatal("late checkpoint restored grants from the previous execution host")
	}
}

func TestOwnerRechecksRevokedAccessBeforePublicHistoryWork(t *testing.T) {
	root, messages := readStateFixture(t)
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(clone(row.Get("chat")))
	obj(obj(chat.Get("metadata")).Get("meta")).Set("privacy", New("private", true))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	before := chatRunTestBytes(t, root)
	owner := &Owner{}
	begun := owner.Call(New("op", "access", "command", "begin", "change", "unlock", "sessionId", "chat", "userId", "user-1", "executionHost", "live-host"), nil)
	token := obj(begun.Get("value")).Get("slot")
	owner.Call(New("op", "access", "command", "finish", "sessionId", "chat", "userId", "user-1", "slot", token, "result", New("grant", true)), nil)
	owner.Call(New("op", "access", "command", "begin", "change", "lock", "sessionId", "chat", "userId", "user-1"), nil)
	result := owner.Call(New("op", "autonomy", "action", "read-state", "command", "acknowledge", "directory", root, "sessionId", "chat", "userId", "user-1", "requireUnlocked", true, "unlocked", []any{"chat"}, "receipts", []any{New("id", 1, "token", chatRunReplyToken(obj(messages[0])))}), nil)
	if obj(result.Get("value")).Get("error") != "Session is locked" {
		t.Fatal("stale grant authorized read work", string(Encode(result)))
	}
	if string(before) != string(chatRunTestBytes(t, root)) {
		t.Fatal("denied history operation modified canonical data")
	}
}

func TestOwnerInspectorRechecksCurrentGrantsInsteadOfCallerSnapshot(t *testing.T) {
	q, root := inspectionFixture(t, "detail", false)
	row, err := Read(str(q.Get("directory")), "thought")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	obj(obj(chat.Get("metadata")).Get("meta")).Set("privacy", New("private", true))
	if _, err := Write(str(q.Get("directory")), chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	begin := owner.Call(New("op", "access", "command", "begin", "change", "unlock", "userId", "clara", "sessionId", "thought"), nil)
	owner.Call(New("op", "access", "command", "finish", "userId", "clara", "sessionId", "thought", "slot", obj(begin.Get("value")).Get("slot"), "result", New("grant", true)), nil)
	before := inspectionDisk(t, root)
	visible := obj(obj(owner.Call(q, nil).Get("value")).Get("value"))
	if visible.Get("session") == nil {
		t.Fatalf("current grant was ignored: %s", Encode(visible))
	}
	owner.Call(New("op", "access", "command", "begin", "change", "lock", "userId", "clara", "sessionId", "thought"), nil)
	denied := obj(obj(owner.Call(q, nil).Get("value")).Get("value"))
	if num(denied.Get("status")) != 423 {
		t.Fatalf("stale snapshot exposed private history: %s", Encode(denied))
	}
	if inspectionDisk(t, root) != before {
		t.Fatal("inspection changed private history")
	}
}

func TestDeletionReservationBlocksNewWorkAndAllowsAcceptedSettlement(t *testing.T) {
	actions := jobTestRoot(t)
	root := filepath.Join(filepath.Dir(actions), "chats")
	owner := &Owner{}
	call := func(q *Object) *Object {
		t.Helper()
		reply := owner.Call(q, nil)
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
		return obj(reply.Get("value"))
	}
	job := func(input *Object) *Object {
		return call(New("op", "job", "root", actions, "method", "create", "args", []any{input}, "now", float64(10000), "retained", []any{}))
	}
	old := job(jobTestInput())
	if old.Has("error") {
		t.Fatal(string(Encode(old)))
	}
	oldID := obj(old.Get("value")).Get("id")
	runFrame := New("op", "autonomy", "action", "chatRun", "command", "create", "directory", root, "sessionId", "chat", "runId", "run", "now", float64(10000))
	run := call(runFrame)
	if run.Has("error") {
		t.Fatal(string(Encode(run)))
	}
	reservation := call(New("op", "autonomy", "action", "mutation", "command", "delete-begin", "directory", root, "sessionId", "chat", "reservation", "delete-intent"))
	if reservation.Has("error") {
		t.Fatal(string(Encode(reservation)))
	}
	snapshot := owner.Checkpoint()
	// An accepted call still reconciles to its original durable identity.
	if retry := job(jobTestInput()); obj(retry.Get("value")).Get("id") != oldID {
		t.Fatal(string(Encode(retry)))
	}
	input := jobTestInput().Copy()
	input.Set("callId", "new-call")
	if value := job(input); value.Get("error") != "Conversation is being deleted" {
		t.Fatal("new job admitted", string(Encode(value)))
	}
	replacement := &Owner{}
	replacement.Observe(snapshot)
	owner = replacement
	if value := call(runFrame.Copy().Merge(New("runId", "new-run"))); value.Get("error") != "Conversation is being deleted" {
		t.Fatal("new run admitted", string(Encode(value)))
	}
	queued := New("op", "autonomy", "action", "queue", "command", "accept", "directory", root, "sessionId", "chat", "requestId", "new-input", "content", "new input", "options", New(), "now", float64(10000))
	if value := call(queued); value.Get("error") != "Conversation is being deleted" {
		t.Fatal("new input admitted", string(Encode(value)))
	}
	accepted := obj(run.Get("value"))
	finish := runFrame.Copy().Merge(New("command", "finish", "status", "cancelled", "messageId", accepted.Get("messageId"), "messageCreatedAt", accepted.Get("createdAt"), "contentHash", accepted.Get("contentHash"), "events", []any{}))
	if value := call(finish); value.Has("error") {
		t.Fatal("accepted result could not settle", string(Encode(value)))
	}
	target := obj(obj(call(New("op", "autonomy", "action", "mutation", "command", "history-target", "directory", root, "sessionId", "chat", "deleting", true)).Get("value")).Get("value"))
	remove := New("op", "autonomy", "action", "mutation", "command", "delete", "directory", root, "sessionId", "chat", "reservation", "delete-intent", "now", float64(10000)).Merge(target)
	if value := call(remove); value.Has("error") {
		t.Fatal(string(Encode(value)))
	}
	if files, err := Files(root); err != nil || len(files) != 0 {
		t.Fatal("deleted chat remains", files, err)
	}
	if len(obj(obj(owner.Checkpoint().Get("guard")).Get("deleting")).Keys()) != 0 {
		t.Fatal("completed deletion kept a reservation")
	}
}

func TestOwnerContinuesAfterUnknownRequestWithLargeUnicode(t *testing.T) {
	owner := &Owner{}
	if !owner.Call(New("op", "unknown"), nil).Has("error") {
		t.Fatal("unknown request was accepted")
	}
	text := strings.Repeat("🌿\u2028\u2029\n", 20000)
	reply := owner.Call(New("op", "search-text", "content", New("parts", []any{New("type", "text", "text", text)}), "role", "user"), nil)
	if reply.Get("value") != text || reply.Has("error") {
		t.Fatal("truncated or changed large Unicode response")
	}
}
