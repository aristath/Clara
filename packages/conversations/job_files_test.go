package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestChildOutcomeReceiptSurvivesRetirementReopenAndDamagedParentRepair(t *testing.T) {
	root := jobTestRoot(t)
	input := jobTestInput()
	obj(input.Get("owner")).Del("sessionId")
	parent := obj(jobTestValue(t, root, "create", input))
	childInput := jobTestInput().Merge(New("callId", "child", "owner", New("userId", "user-1", "runId", parent.Get("id"), "parentJobId", parent.Get("id"), "workspace", "/workspace")))
	child := obj(jobTestValue(t, root, "create", childInput))
	result := New("ok", true, "text", "Sent once", "data", New("value", 4))
	jobTestValue(t, root, "finish", child.Get("id"), "succeeded", result)
	jobTestValue(t, root, "markDelivered", child.Get("id"))
	if _, err := os.Stat(filepath.Join(root, str(child.Get("id"))+".md")); !os.IsNotExist(err) {
		t.Fatal("Completed child retained a duplicate standalone record", err)
	}
	jobTestValue(t, root, "close")
	if rows := arr(jobTestValue(t, root, "listMetadata")); len(rows) != 1 || obj(rows[0]).Get("id") != parent.Get("id") {
		t.Fatal("Reopen lost parent or restored retired child", string(Encode(rows)))
	}
	if children := arr(jobTestValue(t, root, "children", parent.Get("id"))); len(children) != 1 || !j.DeepEqual(obj(children[0]).Get("result"), result) {
		t.Fatal("Parent lost its retired child's exact outcome", string(Encode(children)))
	}
	path := filepath.Join(root, str(parent.Get("id"))+".md")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		name    string
		payload any
		missing bool
	}{
		{name: "malformed text", payload: "damaged"}, {name: "null", payload: nil}, {name: "false", payload: false}, {name: "missing", missing: true}, {name: "array receipt", payload: New("revision", 1, "value", []any{})}, {name: "invalid receipt value", payload: New("revision", 1, "value", New("damaged", true))},
	} {
		t.Run(row.name, func(t *testing.T) {
			blocks, err := Blocks(string(original))
			if err != nil {
				t.Fatal(err)
			}
			block := obj(blocks[0])
			action, err := ParseAction(obj(block.Get("metadata")), str(block.Get("body")))
			if err != nil {
				t.Fatal(err)
			}
			payloads := obj(action.Get("payloads"))
			if row.missing {
				payloads.Del("call-results.json")
			} else {
				payloads.Set("call-results.json", row.payload)
			}
			encoded, err := SerializeAction(str(parent.Get("id")), action)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(encoded), 0600); err != nil {
				t.Fatal(err)
			}
			reply, err := jobTestRequest(root, "create", childInput)
			if err != nil || reply.Get("error") == nil || reply.Get("storage") != true {
				t.Fatal("Damaged receipt admitted the same effect again", reply, err)
			}
			healthy := obj(jobTestValue(t, root, "create", input.Copy().Merge(New("callId", "healthy-"+row.name))))
			jobTestValue(t, root, "finish", healthy.Get("id"), "succeeded", New("ok", true, "text", "Independent work finished"))
			jobTestValue(t, root, "markDelivered", healthy.Get("id"))
			if err := os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			if replay := obj(jobTestValue(t, root, "create", childInput)); replay.Get("id") != child.Get("id") || !j.DeepEqual(replay.Get("result"), result) {
				t.Fatal("Repair lost or changed the original child receipt", string(Encode(replay)))
			}
		})
	}
	jobTestValue(t, root, "finish", parent.Get("id"), "succeeded", New("ok", true, "text", "All finished"))
	jobTestValue(t, root, "markDelivered", parent.Get("id"))
	if len(arr(jobTestValue(t, root, "listMetadata"))) != 0 || obj(jobTestValue(t, root, "get", child.Get("id"))) != nil {
		t.Fatal("Completed parent retained child outcome history")
	}
}

func TestJobMetadataAndUndeliveredOrderDoNotRequireArgumentOrResultBodies(t *testing.T) {
	root := jobTestRoot(t)
	input := jobTestInput()
	obj(input.Get("owner")).Del("sessionId")
	expected := []any{}
	for _, status := range []string{"queued", "running", "pending", "succeeded", "failed", "cancelled", "unknown"} {
		for _, delivered := range []bool{false, true} {
			call := status
			if delivered {
				call += "-delivered"
			}
			job := obj(jobTestValue(t, root, "create", input.Copy().Merge(New("callId", call))))
			if status == "running" {
				jobTestValue(t, root, "claim", job.Get("id"))
			} else if status == "pending" {
				jobTestValue(t, root, "claim", job.Get("id"))
				jobTestValue(t, root, "pending", job.Get("id"), []any{}, New("ok", true, "text", "Saved output"))
			} else if status != "queued" {
				jobTestValue(t, root, "finish", job.Get("id"), status, New("ok", true, "text", "Saved output"))
				if !delivered {
					expected = append(expected, job.Get("id"))
				}
			}
			if delivered {
				jobTestValue(t, root, "markDelivered", job.Get("id"))
			}
		}
	}
	ids := []any{}
	for _, value := range arr(jobTestValue(t, root, "undelivered")) {
		meta := obj(value)
		ids = append(ids, meta.Get("id"))
		if meta.Has("args") || meta.Has("result") {
			t.Fatal("Polling loaded a full payload", string(Encode(meta)))
		}
	}
	if !j.DeepEqual(ids, expected) {
		t.Fatal("Undelivered selection lost terminal insertion order", string(Encode(ids)), string(Encode(expected)))
	}
	standalone := obj(jobTestValue(t, root, "create", input.Copy().Merge(New("callId", "metadata-only"))))
	id := str(standalone.Get("id"))
	path := filepath.Join(root, id+".md")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	blocks, err := Blocks(string(data))
	if err != nil {
		t.Fatal(err)
	}
	block := obj(blocks[0])
	action, err := ParseAction(obj(block.Get("metadata")), str(block.Get("body")))
	if err != nil {
		t.Fatal(err)
	}
	obj(action.Get("payloads")).Set("args.json", "payload requires repair")
	encoded, err := SerializeAction(id, action)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(encoded), 0600); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "close")
	meta := obj(jobTestValue(t, root, "getMetadata", id))
	if meta.Get("status") != "queued" || meta.Has("args") {
		t.Fatal("Scheduling metadata required unreadable arguments", string(Encode(meta)))
	}
	if len(arr(jobTestValue(t, root, "listMetadata", []any{}))) != 0 {
		t.Fatal("Explicit empty status selection became all work")
	}
	if reply, err := jobTestRequest(root, "get", id); err != nil || reply.Get("error") == nil {
		t.Fatal("Full reads silently accepted damaged arguments", reply, err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != encoded {
		t.Fatal("Metadata read overwrote a damaged payload", err)
	}
}

func TestJobCheckpointsAcceptEncodedPayloadsAndRejectEscapingPaths(t *testing.T) {
	root := jobTestRoot(t)
	input := jobTestInput()
	obj(input.Get("owner")).Del("sessionId")
	parent := obj(jobTestValue(t, root, "create", input))
	id := str(parent.Get("id"))
	path := filepath.Join(root, id+".md")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	blocks, err := Blocks(string(data))
	if err != nil {
		t.Fatal(err)
	}
	block := obj(blocks[0])
	action, err := ParseAction(obj(block.Get("metadata")), str(block.Get("body")))
	if err != nil {
		t.Fatal(err)
	}
	value := New("index", 0, "status", "running", "childId", "existing-child")
	obj(action.Get("payloads")).Set("iterations/0/meta.json", string(Encode(New("revision", "3", "value", value))))
	encoded, err := SerializeAction(id, action)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(encoded), 0600); err != nil {
		t.Fatal(err)
	}
	payload := obj(jobTestValue(t, root, "files.read", id, "iterations/0/meta.json"))
	if num(payload.Get("revision")) != 3 || !j.DeepEqual(payload.Get("value"), value) {
		t.Fatal("Equivalent encoded checkpoint was rejected or changed", string(Encode(payload)))
	}
	if reply, err := jobTestRequest(root, "readCheckpoint", id, "../../secret.json"); err != nil || reply.Get("error") == nil || !strings.Contains(str(reply.Get("error")), "Invalid") {
		t.Fatal("Escaping checkpoint path was accepted", reply, err)
	}
	if obj(jobTestValue(t, root, "get", "../secret")) != nil {
		t.Fatal("Escaping job ID was read")
	}
	for _, name := range []string{"items", "state.json"} {
		if _, err := os.Stat(filepath.Join(root, name)); !os.IsNotExist(err) {
			t.Fatal("A duplicate payload store was created", name, err)
		}
	}
}

func TestArchivedChatKeepsAcceptedJobIdentityAndResultUntilCanonicalDeletion(t *testing.T) {
	root := jobTestRoot(t)
	chats := filepath.Join(filepath.Dir(root), "chats")
	input := jobTestInput()
	obj(input.Get("owner")).Set("messageId", float64(1))
	job := obj(jobTestValue(t, root, "create", input))
	id := job.Get("id")
	row, err := Read(chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	obj(chat.Get("metadata")).Set("archived_at", float64(123))
	if _, err := Write(chats, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "close")
	if replay := obj(jobTestValue(t, root, "create", input)); replay.Get("id") != id {
		t.Fatal("archive/reopen duplicated accepted job", replay)
	}
	outcome := New("ok", true, "text", "Documentation read", "data", New("retained", true))
	jobTestValue(t, root, "finish", id, "succeeded", outcome)
	jobTestValue(t, root, "markDelivered", id)
	jobTestValue(t, root, "close")
	if result := jobTestValue(t, root, "getResult", id); !j.DeepEqual(result, outcome) {
		t.Fatal("archived result lost on reopen", string(Encode(result)))
	}
	if _, err := os.Stat(filepath.Join(chats, "chat.md")); !os.IsNotExist(err) {
		t.Fatal("job publication recreated unarchived chat", err)
	}
	c := autonomyClient{t: t}
	c.ok("mutation", mutationFrame(t, chats, "delete"))
	jobTestValue(t, root, "close")
	if result := jobTestValue(t, root, "getResult", id); obj(result) != nil {
		t.Fatal("canonical deletion retained attached job outcome", result)
	}
	if reply, err := jobTestRequest(root, "create", input); err == nil && !reply.Has("error") {
		t.Fatal("deleted job was admitted again", reply)
	}
	if _, err := os.Stat(filepath.Join(chats, "archived/chat.md")); !os.IsNotExist(err) {
		t.Fatal("late action recreated deleted archive", err)
	}
}

func TestAttachedJobReconstructsTypedPayloadsOnceAndDetectsEditedResult(t *testing.T) {
	root := jobTestRoot(t)
	chats := filepath.Join(filepath.Dir(root), "chats")
	row, err := Read(chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	message := obj(arr(chat.Get("messages"))[0])
	args, data := New("prompt", "A unique garden prompt"), New("id", "generated-garden", "detail", "All useful result data")
	message.Set("role", "assistant")
	message.Set("content", NormalizeContent(New("version", 2, "parts", []any{
		New("type", "tool_call", "id", "call", "name", "generate_image", "args", args),
		New("type", "tool_result", "id", "call", "name", "generate_image", "result", "Image saved.\n[data]\n"+string(Encode(data))),
	})))
	if _, err := Write(chats, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	input := jobTestInput().Merge(New("name", "generate_image", "callId", "call", "args", args))
	obj(input.Get("owner")).Set("messageId", float64(1))
	job := obj(jobTestValue(t, root, "create", input))
	id := job.Get("id")
	outcome := New("ok", true, "text", "Image saved.", "data", data)
	jobTestValue(t, root, "finish", id, "succeeded", outcome)
	jobTestValue(t, root, "markDelivered", id)
	jobTestValue(t, root, "close")
	if result := jobTestValue(t, root, "getResult", id); !j.DeepEqual(result, outcome) {
		t.Fatal("typed result changed", string(Encode(result)))
	}
	if actual := jobTestValue(t, root, "getArguments", id); !j.DeepEqual(actual, args) {
		t.Fatal("original arguments changed", actual)
	}
	raw, err := os.ReadFile(filepath.Join(chats, "chat.md"))
	if err != nil || strings.Count(string(raw), string(Encode(data))) != 1 {
		t.Fatal("result payload duplicated", err, string(raw))
	}
	row, err = Read(chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(row.Get("chat"))
	message = obj(arr(chat.Get("messages"))[0])
	if obj(obj(obj(message.Get("actions")).Get(str(id))).Get("payloads")).Has("args.json") {
		t.Fatal("arguments retained in duplicate payload")
	}
	parts := arr(obj(message.Get("content")).Get("parts"))
	obj(parts[1]).Set("result", "Deliberately edited result.")
	if _, err := Write(chats, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if reply, err := jobTestRequest(root, "getResult", id); err == nil && !reply.Has("error") {
		t.Fatal("edited result returned as original accepted outcome", reply)
	}
}
