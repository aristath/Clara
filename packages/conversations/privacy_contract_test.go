package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrivacyPlansKeepOneVerifierRevisionAndOriginalSourceAcrossRecovery(t *testing.T) {
	root := chatRunTestRoot(t)
	owner := &Owner{}
	call := func(action string, fields *Object) *Object {
		t.Helper()
		reply := owner.Call(New("op", "autonomy", "action", action, "directory", root, "userId", "user-1", "sessionId", "chat", "now", float64(10000)).Merge(fields), nil)
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
		return obj(reply.Get("value"))
	}
	prepare := obj(call("privacy", New("command", "prepare", "change", "private", "password", "known α🙂")).Get("value"))
	plan := obj(prepare.Get("plan"))
	retained := string(Encode(plan))
	if plan == nil || strings.Contains(string(Encode(plan.Get("after"))), "known") || obj(obj(plan.Get("after")).Get("password")).Get("algorithm") != "scrypt" {
		t.Fatal("privacy preparation lost verifier boundary", string(Encode(prepare)))
	}
	path := filepath.Join(root, "chat.md")
	held := root + "-held"
	if err := os.Rename(root, held); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := os.Stat(held); err == nil {
			_ = os.RemoveAll(root)
			_ = os.Rename(held, root)
		}
	})
	originalOwner := owner
	owner = &Owner{}
	owner.Observe(originalOwner.Checkpoint())
	for _, replacement := range []bool{false, true} {
		if replacement {
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
		}
		reply := call("mutation", New("command", "privacy", "plan", plan, "recovering", true))
		if !reply.Has("error") || reply.Get("storage") != true || string(Encode(plan)) != retained {
			t.Fatal("unavailable source accepted or changed verifier", string(Encode(reply)))
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("privacy bootstrapped replacement", err)
		}
	}
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, root); err != nil {
		t.Fatal(err)
	}
	applied := call("mutation", New("command", "privacy", "plan", plan, "recovering", true))
	if applied.Has("error") {
		t.Fatal(string(Encode(applied)))
	}
	bytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	call("mutation", New("command", "privacy", "plan", plan, "recovering", true))
	after, err := os.ReadFile(path)
	if err != nil || string(bytes) != string(after) {
		t.Fatal("lost acknowledgement repeated privacy revision", err)
	}
	unlock := func(password string) *Object {
		return obj(call("privacy", New("command", "prepare", "change", "unlock", "password", password)).Get("value"))
	}
	if obj(unlock("wrong").Get("result")).Get("value") != "invalid" || obj(unlock("known α🙂").Get("result")).Get("value") != "ok" {
		t.Fatal("prepared verifier changed accepted password")
	}
	document, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	if obj(obj(document.Get("chat")).Get("metadata")).Get("revision") != float64(2) {
		t.Fatal("privacy replay advanced revision", string(Encode(document)))
	}
	// A newer public change and independent metadata supersede the old plan.
	begun := owner.Call(New("op", "access", "command", "begin", "change", "unlock", "userId", "user-1", "sessionId", "chat"), nil)
	owner.Call(New("op", "access", "command", "finish", "userId", "user-1", "sessionId", "chat", "slot", obj(begun.Get("value")).Get("slot"), "result", New("grant", true)), nil)
	public := obj(call("privacy", New("command", "prepare", "change", "public", "unlocked", []any{"chat"})).Get("value"))
	if public.Get("plan") == nil {
		t.Fatal("authorized public change did not prepare", string(Encode(public)))
	}
	call("mutation", New("command", "privacy", "plan", public.Get("plan")))
	document, err = Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	current := obj(document.Get("chat"))
	metadata := obj(current.Get("metadata"))
	metadata.Set("name", "Newer title")
	obj(metadata.Get("meta")).Set("custom", "Keep me")
	if _, err := Write(root, current, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	bytes, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if reply := call("mutation", New("command", "privacy", "plan", plan, "recovering", true)); reply.Get("error") != errConversationChanged.Error() {
		t.Fatal("old private plan superseded a newer public change", string(Encode(reply)))
	}
	after, err = os.ReadFile(path)
	if err != nil || string(after) != string(bytes) {
		t.Fatal("rejected privacy changed source", err)
	}
	old := obj(obj(call("privacy", New("command", "prepare", "change", "private", "password", "old password")).Get("value")).Get("plan"))
	newer := obj(obj(call("privacy", New("command", "prepare", "change", "private", "password", "new password")).Get("value")).Get("plan"))
	if old == nil || newer == nil {
		t.Fatal("private changes did not prepare")
	}
	call("mutation", New("command", "privacy", "plan", newer))
	bytes, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if reply := call("mutation", New("command", "privacy", "plan", old, "recovering", true)); reply.Get("error") != errConversationChanged.Error() {
		t.Fatal("unpublished older password superseded newer verifier", string(Encode(reply)))
	}
	after, err = os.ReadFile(path)
	if err != nil || string(after) != string(bytes) || obj(unlock("old password").Get("result")).Get("value") != "invalid" || obj(unlock("new password").Get("result")).Get("value") != "ok" {
		t.Fatal("newer password was not preserved", err)
	}
}

func TestPrivacyKeepsMaskedTitlesNotificationExclusionWorkerLocksAndDamagedHistory(t *testing.T) {
	root := chatRunTestRoot(t)
	owner := &Owner{}
	call := func(action string, fields *Object) *Object {
		t.Helper()
		reply := owner.Call(New("op", "autonomy", "action", action, "directory", root, "sessionId", "chat", "userId", "user-1", "now", float64(10000)).Merge(fields), nil)
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
		return obj(reply.Get("value"))
	}
	for _, change := range []string{"private", "public", "unlock"} {
		value := obj(call("privacy", New("command", "prepare", "change", change, "sessionId", "system_notifications", "password", "known")).Get("value"))
		if value.Get("plan") != nil || obj(value.Get("result")).Get("value") == true || obj(value.Get("result")).Get("value") == "ok" {
			t.Fatal("system notification log accepted privacy", change, string(Encode(value)))
		}
	}
	plan := obj(obj(call("privacy", New("command", "prepare", "change", "private", "password", "known")).Get("value")).Get("plan"))
	call("mutation", New("command", "privacy", "plan", plan))
	workerChat := testChat()
	obj(workerChat.Get("metadata")).Merge(New("id", "worker", "meta", New("system", New("kind", "worker", "jobId", "branch", "ownerUserId", "user-1", "parentSessionId", "chat"))))
	obj(arr(workerChat.Get("messages"))[0]).Set("session_id", "worker")
	if _, err := Write(root, workerChat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	row := New("id", "chat", "name", "Original", "meta", string(Encode(New("privacy", plan.Get("after")))))
	summary := obj(call("privacy", New("command", "summary", "row", row)).Get("value"))
	name := str(summary.Get("name"))
	if summary.Get("private") != true || summary.Get("locked") != true || len(name) != 64 || strings.Trim(name, "0123456789abcdef") != "" {
		t.Fatal("locked title not masked", string(Encode(summary)))
	}
	workerRow := New("id", "worker", "meta", string(Encode(obj(obj(workerChat.Get("metadata")).Get("meta")))))
	for _, unlocked := range []bool{false, true} {
		if unlocked {
			begun := owner.Call(New("op", "access", "command", "begin", "change", "unlock", "userId", "user-1", "sessionId", "chat"), nil)
			owner.Call(New("op", "access", "command", "finish", "userId", "user-1", "sessionId", "chat", "slot", obj(begun.Get("value")).Get("slot"), "result", New("grant", true)), nil)
		}
		if got := call("privacy", New("command", "locked", "row", workerRow)).Get("value"); got != !unlocked {
			t.Fatal("worker did not inherit parent grant", got)
		}
	}
	owner.Call(New("op", "access", "command", "begin", "change", "lock", "userId", "user-1", "sessionId", "chat"), nil)
	path := filepath.Join(root, "chat.md")
	good, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	damaged := string(good) + "\n<!-- clara:message -->\nbroken\n"
	if err := os.WriteFile(path, []byte(damaged), 0600); err != nil {
		t.Fatal(err)
	}
	wrong := obj(call("privacy", New("command", "prepare", "change", "unlock", "password", "wrong")).Get("value"))
	if obj(wrong.Get("result")).Get("value") != "invalid" {
		t.Fatal("damaged history defeated header password check", wrong)
	}
	if reply := call("privacy", New("command", "prepare", "change", "unlock", "password", "known")); !reply.Has("error") {
		t.Fatal("damaged history granted unlock", string(Encode(reply)))
	}
	if reply := call("privacy", New("command", "prepare", "change", "private", "password", "blocked")); !strings.Contains(str(reply.Get("error")), "locked") {
		t.Fatal("locked damaged source accepted privacy", string(Encode(reply)))
	}
	after, err := os.ReadFile(path)
	if err != nil || string(after) != damaged {
		t.Fatal("privacy overwrote damaged history", err)
	}
	if err := os.WriteFile(path, good, 0600); err != nil {
		t.Fatal(err)
	}
	document, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	current := obj(document.Get("chat"))
	obj(obj(obj(current.Get("metadata")).Get("meta")).Get("privacy")).Set("password", nil)
	if _, err := Write(root, current, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if reply := call("privacy", New("command", "prepare", "change", "unlock", "password", "known")); !strings.Contains(str(reply.Get("error")), "null") {
		t.Fatal("malformed verifier granted access", string(Encode(reply)))
	}
	after, err = os.ReadFile(path)
	if err != nil || !j.DeepEqual(string(before), string(after)) {
		t.Fatal("malformed verifier source changed", err)
	}
}
