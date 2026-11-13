package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func queueTestAccept(t *testing.T, c *autonomyClient, root, request string) *Object {
	t.Helper()
	return obj(c.ok("queue", New("command", "accept", "directory", filepath.Join(filepath.Dir(root), "chats"), "sessionId", "chat", "requestId", request, "content", `{"version":1,"parts":[{"type":"text","text":"Next 🌿"}]}`, "options", "{}", "now", 2000)))
}
func queueTestRow(t *testing.T, c *autonomyClient, root string, id any) *Object {
	t.Helper()
	return obj(c.ok("queue", New("command", "read", "directory", filepath.Join(filepath.Dir(root), "chats"), "id", id)))
}
func TestQueueClaimLinksTranscriptAndReusesUnregisteredIdentity(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	row := queueTestAccept(t, &c, root, "once")
	first := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))).Get("run"))
	if first == nil {
		t.Fatal("missing claim")
	}
	second := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))).Get("run"))
	if second.Get("runId") != first.Get("runId") {
		t.Fatal("uncertain claim changed identity")
	}
	saved := queueTestRow(t, &c, root, row.Get("id"))
	document, _ := Read(filepath.Join(filepath.Dir(root), "chats"), "chat")
	count := 0
	for _, value := range arr(obj(document.Get("chat")).Get("messages")) {
		if obj(value).Get("request_id") == "once" {
			count++
		}
	}
	if count != 1 || saved.Get("message_id") == nil || saved.Get("run_id") != first.Get("runId") {
		t.Fatal("claim is not durably linked to one transcript row")
	}
}
func TestQueueStaleCompletionCannotOverwriteRetry(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	row := queueTestAccept(t, &c, root, "once")
	chats := filepath.Join(filepath.Dir(root), "chats")
	first := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))).Get("run"))
	c.ok("queue", New("command", "finish", "directory", chats, "id", row.Get("id"), "runId", first.Get("runId"), "status", "error", "error", "Disconnected"))
	jobTestValue(t, root, "queueRetry", New("id", row.Get("id"), "sessionId", "chat"))
	second := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))).Get("run"))
	if first.Get("runId") == second.Get("runId") {
		t.Fatal("intentional retry did not get a new run")
	}
	path, _ := Path(chats, "chat")
	before, _ := os.ReadFile(path)
	c.ok("queue", New("command", "finish", "directory", chats, "id", row.Get("id"), "runId", first.Get("runId"), "status", "done"))
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("stale completion changed the retry")
	}
}
func TestQueueHistoryDiscardAndDeleteKeepCompactReceipts(t *testing.T) {
	for _, action := range []string{"clear", "cutoff", "delete", "restore"} {
		t.Run(action, func(t *testing.T) {
			root := jobTestRoot(t)
			c := autonomyClient{t: t}
			row := queueTestAccept(t, &c, root, "once")
			chats := filepath.Join(filepath.Dir(root), "chats")
			document, _ := Read(chats, "chat")
			original := obj(clone(document.Get("chat")))
			switch action {
			case "clear":
				c.ok("queue", New("command", "clear", "directory", chats, "sessionId", "chat"))
			case "cutoff":
				chat := obj(clone(document.Get("chat")))
				obj(obj(chat.Get("metadata")).Get("meta")).Set("history_queue_cutoff", row.Get("id"))
				if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
			case "delete":
				c.ok("mutation", mutationFrame(t, chats, "delete"))
				if _, err := os.Stat(filepath.Join(chats, "chat.md")); !os.IsNotExist(err) {
					t.Fatal("deleted chat file survived")
				}
				if !c.call("queue", New("command", "accept", "directory", chats, "sessionId", "chat", "requestId", "once", "content", "Late input", "options", "{}", "now", 13000)).Has("error") {
					t.Fatal("deleted chat accepted a late send")
				}
				return
			case "restore":
				c.ok("queue", New("command", "clear", "directory", chats, "sessionId", "chat"))
				current, _ := Read(chats, "chat")
				obj(original.Get("metadata")).Set("revision", obj(obj(current.Get("chat")).Get("metadata")).Get("revision"))
				if _, err := Write(chats, original, false, "", str(current.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
			}
			replay := queueTestAccept(t, &c, root, "once")
			if replay.Get("id") != row.Get("id") || replay.Get("status") != "done" {
				t.Fatal("discarded send was resurrected")
			}
			saved, _ := Read(chats, "chat")
			raw := obj(obj(obj(saved.Get("chat")).Get("state")).Get("queue")).Get(string(Encode(row.Get("id"))))
			if obj(raw).Has("content") || obj(raw).Has("options") {
				t.Fatal("discard retained private content/options")
			}
		})
	}
}
func TestQueueUnavailableAndDamagedRecordsPreserveWork(t *testing.T) {
	for _, damage := range []string{"missing-file", "missing-receipt", "unknown-status", "foreign-owner", "missing-content", "broken-options"} {
		t.Run(damage, func(t *testing.T) {
			root := jobTestRoot(t)
			c := autonomyClient{t: t}
			row := queueTestAccept(t, &c, root, "once")
			chats := filepath.Join(filepath.Dir(root), "chats")
			path, _ := Path(chats, "chat")
			intact, _ := os.ReadFile(path)
			switch damage {
			case "missing-file":
				if err := os.Rename(path, path+".retained"); err != nil {
					t.Fatal(err)
				}
			default:
				document, _ := Read(chats, "chat")
				chat := obj(clone(document.Get("chat")))
				queue := obj(obj(chat.Get("state")).Get("queue"))
				saved := obj(queue.Get(string(Encode(row.Get("id")))))
				switch damage {
				case "missing-receipt":
					queue.Del(string(Encode(row.Get("id"))))
				case "unknown-status":
					saved.Set("status", "unknown")
				case "foreign-owner":
					saved.Set("session_id", "foreign")
				case "missing-content":
					saved.Del("content")
				case "broken-options":
					saved.Set("options", "{broken")
				}
				text, err := Serialize(chat)
				if err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(path, []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
			}
			before, _ := os.ReadFile(path)
			if damage == "broken-options" {
				reply, err := jobTestRequest(root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))
				if err == nil && !reply.Has("error") {
					t.Fatal("unreadable options admitted")
				}
			} else {
				reply := c.call("queue", New("command", "read", "directory", chats, "id", row.Get("id")))
				if !reply.Has("error") {
					t.Fatal("damaged receipt became empty/replacement")
				}
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("damaged accepted work changed")
			}
			if err := os.WriteFile(path, intact, 0600); err != nil {
				t.Fatal(err)
			}
			resumed := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))).Get("run"))
			if resumed == nil {
				t.Fatal("repair did not resume work")
			}
		})
	}
}
func TestQueueCanonicalEditsPreserveCallerAndCancelLinkedInput(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	row := queueTestAccept(t, &c, root, "once")
	jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))
	chats := filepath.Join(filepath.Dir(root), "chats")
	saved := queueTestRow(t, &c, root, row.Get("id"))
	document, _ := Read(chats, "chat")
	chat := obj(clone(document.Get("chat")))
	message := messageByID(chat, saved.Get("message_id"))
	obj(message.Get("content")).Set("parts", []any{New("type", "text", "text", "Edited")})
	before := string(Encode(chat))
	receipt, err := Write(chats, chat, false, "", str(document.Get("fingerprint")))
	if err != nil {
		t.Fatal(err)
	}
	if string(Encode(chat)) != before {
		t.Fatal("writer mutated caller")
	}
	if !strings.Contains(string(Encode(receipt.Get("canonical"))), "done") {
		t.Fatal("canonical delta omitted queue invalidation")
	}
	if queueTestRow(t, &c, root, row.Get("id")).Get("status") != "done" {
		t.Fatal("linked edit retained pending input")
	}
}

func TestQueueMissingRegisteredRunDoesNotAuthorizeAnotherExecution(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	queueTestAccept(t, &c, root, "once")
	claim := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))).Get("run"))
	chats := filepath.Join(filepath.Dir(root), "chats")
	document, _ := Read(chats, "chat")
	chat := obj(clone(document.Get("chat")))
	chat.Set("messages", append(arr(chat.Get("messages")), New("id", 999, "session_id", "chat", "role", "assistant", "state", "final", "created_at", 2000, "request_id", "run:"+str(claim.Get("runId")), "content", New("version", 1, "parts", []any{New("type", "text", "text", "Already produced")}))))
	if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	path, _ := Path(chats, "chat")
	before, _ := os.ReadFile(path)
	reply, err := jobTestRequest(root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))
	if err == nil && !reply.Has("error") {
		t.Fatal("missing recorded-run state authorized another execution")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("uncertain run changed accepted work")
	}
	document, _ = Read(chats, "chat")
	chat = obj(clone(document.Get("chat")))
	obj(chat.Get("state")).Set("runs", New(str(claim.Get("runId")), New("id", claim.Get("runId"), "refId", "chat", "status", "done")))
	if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if result := obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))); result.Has("run") {
		t.Fatal("repair replayed completed work")
	}
}
func TestQueueMalformedContainerCannotBeOverwrittenByUnrelatedEdits(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	queueTestAccept(t, &c, root, "once")
	chats := filepath.Join(filepath.Dir(root), "chats")
	document, _ := Read(chats, "chat")
	chat := obj(clone(document.Get("chat")))
	obj(chat.Get("state")).Set("queue", false)
	// An external damaged state block is readable, but cannot become an empty queue.
	text, err := Serialize(obj(New("metadata", chat.Get("metadata"), "messages", []any{})))
	if err != nil {
		t.Fatal(err)
	}
	text += section("state", New("queue", false), "")
	path, _ := Path(chats, "chat")
	if err = os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	document, err = Read(chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(clone(document.Get("chat")))
	obj(chat.Get("metadata")).Set("name", "An unrelated edit")
	if _, err = Write(chats, chat, false, "", str(document.Get("fingerprint"))); err == nil {
		t.Fatal("damaged queue overwritten")
	}
	after, _ := os.ReadFile(path)
	if string(after) != text {
		t.Fatal("damaged queue bytes changed")
	}
}

func TestQueueMalformedFileDoesNotBlockHealthyConversation(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	queueTestAccept(t, &c, root, "damaged")
	chats := filepath.Join(filepath.Dir(root), "chats")
	healthy := testChat()
	obj(healthy.Get("metadata")).Set("id", "healthy")
	for _, value := range arr(healthy.Get("messages")) {
		obj(value).Set("session_id", "healthy")
	}
	if _, err := Write(chats, healthy, true, "", ""); err != nil {
		t.Fatal(err)
	}
	c.ok("queue", New("command", "accept", "directory", chats, "sessionId", "healthy", "requestId", "healthy", "content", `{"version":1,"parts":[{"type":"text","text":"Healthy"}]}`, "options", "{}", "now", 2000))
	path, _ := Path(chats, "chat")
	bad := "<!-- clara:chat -->\n{}\n"
	if err := os.WriteFile(path, []byte(bad), 0600); err != nil {
		t.Fatal(err)
	}
	candidates := obj(c.ok("queue", New("command", "candidates", "directory", chats)))
	if len(arr(candidates.Get("errors"))) != 1 || len(arr(candidates.Get("ids"))) != 1 || arr(candidates.Get("ids"))[0] != "healthy" {
		t.Fatalf("healthy queue blocked: %s", Encode(candidates))
	}
	if result := obj(jobTestValue(t, root, "queuePlan", New("sessionId", "healthy", "privateEnabled", true))); !result.Has("run") {
		t.Fatal("healthy queue did not dispatch")
	}
	after, _ := os.ReadFile(path)
	if string(after) != bad {
		t.Fatal("damaged file overwritten")
	}
}

func TestQueueExternalLinkedEditDefersWithoutReplacingAcceptedWork(t *testing.T) {
	root := jobTestRoot(t)
	c := autonomyClient{t: t}
	row := queueTestAccept(t, &c, root, "once")
	jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))
	chats := filepath.Join(filepath.Dir(root), "chats")
	path, _ := Path(chats, "chat")
	original, _ := os.ReadFile(path)
	changed := strings.Replace(string(original), "Next 🌿", "Externally edited", 1)
	if changed == string(original) {
		t.Fatal("test did not edit linked input")
	}
	if err := os.WriteFile(path, []byte(changed), 0600); err != nil {
		t.Fatal(err)
	}
	reply, err := jobTestRequest(root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))
	if err == nil && !reply.Has("error") {
		t.Fatal("edited input executed under the old receipt")
	}
	after, _ := os.ReadFile(path)
	if string(after) != changed {
		t.Fatal("unavailable accepted content replaced")
	}
	c.ok("queue", New("command", "clear", "directory", chats, "sessionId", "chat"))
	if queueTestRow(t, &c, root, row.Get("id")).Get("status") != "done" {
		t.Fatal("explicit history discard could not retire edited work")
	}
}

func TestQueueHistoryCutoffAcceptsNumericStringsAndDefersUnknownState(t *testing.T) {
	for _, valid := range []bool{true, false} {
		t.Run(string(Encode(valid)), func(t *testing.T) {
			root := jobTestRoot(t)
			c := autonomyClient{t: t}
			row := queueTestAccept(t, &c, root, "once")
			chats := filepath.Join(filepath.Dir(root), "chats")
			document, _ := Read(chats, "chat")
			chat := obj(clone(document.Get("chat")))
			value := "unavailable"
			if valid {
				value = string(Encode(row.Get("id")))
			}
			obj(obj(chat.Get("metadata")).Get("meta")).Set("history_queue_cutoff", value)
			if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			if valid {
				if queueTestRow(t, &c, root, row.Get("id")).Get("status") != "done" {
					t.Fatal("understood history cutoff ignored")
				}
				return
			}
			path, _ := Path(chats, "chat")
			before, _ := os.ReadFile(path)
			reply, err := jobTestRequest(root, "queuePlan", New("sessionId", "chat", "privateEnabled", true))
			if err == nil && !reply.Has("error") {
				t.Fatal("unknown cutoff permitted dispatch")
			}
			if reply := c.call("queue", New("command", "visible", "directory", chats, "sessionId", "chat")); !reply.Has("error") {
				t.Fatal("unknown cutoff became an empty visible queue")
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("unknown cutoff changed accepted work")
			}
		})
	}
}

func TestQueueRecoveryKeepsContinuationAndEveryAcceptedJobAcrossRetries(t *testing.T) {
	root := jobTestRoot(t)
	chats := filepath.Join(filepath.Dir(root), "chats")
	c := autonomyClient{t: t}
	row := queueTestAccept(t, &c, root, "accepted-input")
	plan := func() *Object {
		return obj(jobTestValue(t, root, "queuePlan", New("sessionId", "chat", "privateEnabled", true)))
	}
	run := obj(plan().Get("run"))
	ids := []any{}
	for attempt := range 3 {
		input := jobTestInput().Merge(New("callId", fmt.Sprint("action-", attempt)))
		obj(input.Get("owner")).Merge(New("runId", run.Get("runId"), "continuation", New("agentId", "mail-agent", "skillId", "mail-skill", "temperature", 0.4)))
		job := obj(jobTestValue(t, root, "create", input))
		ids = append(ids, job.Get("id"))
		jobTestValue(t, root, "claim", job.Get("id"))
		jobTestValue(t, root, "pending", job.Get("id"), []any{New("kind", "sentinel_run", "id", "remote-process")}, New("ok", true, "text", "Already accepted"))
		document, err := Read(chats, "chat")
		if err != nil {
			t.Fatal(err)
		}
		chat := obj(document.Get("chat"))
		chat.Ensure("state").Ensure("runs").Set(str(run.Get("runId")), New("id", run.Get("runId"), "refId", "chat", "status", "interrupted"))
		if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
			t.Fatal(err)
		}
		jobTestValue(t, root, "close")
		if value := plan(); value.Has("run") {
			t.Fatal("pending accepted effect authorized another model turn", string(Encode(value)))
		}
		jobTestValue(t, root, "finish", job.Get("id"), "unknown", New("ok", false, "text", "Inspect original target before another action"))
		run = obj(plan().Get("run"))
		body := obj(run.Get("body"))
		if !j.DeepEqual(body.Get("resumeJobIds"), ids) || body.Get("agentId") != "mail-agent" || body.Get("skillId") != "mail-skill" || body.Get("temperature") != 0.4 || len(arr(body.Get("messages"))) != 0 {
			t.Fatal("resumption lost accepted jobs or original continuation", string(Encode(run)))
		}
		c.ok("queue", New("command", "finish", "directory", chats, "id", row.Get("id"), "runId", run.Get("runId"), "status", "error", "error", "Temporary model failure"))
		jobTestValue(t, root, "queueRetry", New("id", row.Get("id"), "sessionId", "chat"))
		run = obj(plan().Get("run"))
		if !j.DeepEqual(obj(run.Get("body")).Get("resumeJobIds"), ids) {
			t.Fatal("retry dropped accepted checkpoint", string(Encode(run)))
		}
	}
	document, err := Read(chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	accepted := 0
	for _, value := range arr(obj(document.Get("chat")).Get("messages")) {
		if obj(value).Get("request_id") == "accepted-input" {
			accepted++
		}
	}
	if accepted != 1 {
		t.Fatal("recovery repeated the original user input", accepted)
	}
}
