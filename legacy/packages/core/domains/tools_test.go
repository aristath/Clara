package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeToolsKeepScratchpadResultsAndProfileRoots(t *testing.T) {
	root := t.TempDir()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", nil)
	call := func(user, name, id string, args *j.Object) *j.Object {
		t.Helper()
		input := j.New("domain", "tool", "user", user, "op", name, "callId", id, "args", args)
		reply := finishDomain(h, input)
		if reply.Get("json") == true {
			input.Set("json", string(j.Encode(args.Get("value"))))
			reply = finishDomain(h, input)
		}
		if reply.Get("error") != nil {
			t.Fatalf("%s: %s", name, j.Encode(reply))
		}
		return reply.Get("result").(*j.Object)
	}
	written := call("user-1", "scratchpad_write", "write", j.New("path", "nested/note", "content", "α🐶"))
	if written.Get("text") != "Wrote 6 bytes to scratchpad:nested/note" {
		t.Fatal(string(j.Encode(written)))
	}
	call("user-1", "scratchpad_write", "append", j.New("path", "nested/note", "content", "+", "mode", "append"))
	read := call("user-1", "scratchpad_read", "read", j.New("path", "nested/note"))
	if read.Get("text") != "α🐶+" || read.Get("data").(*j.Object).Get("bytes") != float64(7) {
		t.Fatal(string(j.Encode(read)))
	}
	value := j.New("zero", float64(0), "rows", []any{"α🐶", false, nil})
	call("user-1", "scratchpad_json_write", "json", j.New("path", "state.json", "value", value))
	jsonRead := call("user-1", "scratchpad_json_read", "json-read", j.New("path", "state.json"))
	if jsonRead.Get("text") != string(j.Pretty(value)) {
		t.Fatal(string(j.Encode(jsonRead)))
	}
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/state.json"))
	if err != nil || string(data) != string(j.Pretty(value))+"\n" {
		t.Fatalf("JSON bytes changed: %q %v", data, err)
	}
	listed := call("user-1", "scratchpad_list", "list", j.New("recursive", "on", "limit", "3"))
	if text := listed.Get("text").(string); !strings.HasPrefix(text, "dir nested\nfile nested/note 7 bytes\nfile state.json ") {
		t.Fatal(text)
	}
	other := call("other", "scratchpad_json_read", "other", j.New("path", "state.json"))
	if other.Get("text") != "null" || other.Get("data").(*j.Object).Get("value") != nil {
		t.Fatal("profiles mixed", string(j.Encode(other)))
	}
}

func TestNativePresenceToolsKeepDeduplicationPagingAndSoulOwnership(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	call := func(user, name, id string, args *j.Object, now float64) *j.Object {
		t.Helper()
		reply := finishDomain(h, j.New("domain", "tool", "user", user, "op", name, "callId", id, "args", args, "now", now))
		if reply.Get("error") != nil {
			t.Fatalf("%s: %s", name, j.Encode(reply))
		}
		return reply.Get("result").(*j.Object).Get("data").(*j.Object)
	}
	first := call("user-1", "presence_write", "first", j.New("text", "Café\nready"), 1000).Get("entry")
	duplicate := call("clara", "presence_write", "duplicate", j.New("text", "Cafe\u0301 ready"), 2000).Get("entry")
	if string(j.Encode(first)) != string(j.Encode(duplicate)) {
		t.Fatal("duplicate changed identity or timestamp")
	}
	call("clara", "presence_write", "next", j.New("text", "New state"), 3000)
	page := call("clara", "presence_read", "read", j.New("limit", "1"), 0)
	if len(page.Get("entries").([]any)) != 1 || page.Get("next_before") == nil {
		t.Fatal(string(j.Encode(page)))
	}
	older := call("user-1", "presence_read", "older", j.New("limit", float64(1), "before", page.Get("next_before")), 0)
	if string(j.Encode(older.Get("entries"))) != string(j.Encode([]any{first})) {
		t.Fatal(string(j.Encode(older)))
	}
	if other := call("other", "presence_read", "other", j.New(), 0); len(other.Get("entries").([]any)) != 0 {
		t.Fatal("presence profiles mixed")
	}
}

func TestToolReplyLossRetainsItsAppendReceiptThroughOwnerReplacement(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	input := j.New("domain", "tool", "op", "scratchpad_write", "callId", "original", "args", j.New("path", "notes", "content", "same\n", "mode", "append"))
	prepared := h.privateCall(input)
	next := prepared.Get("next").(*j.Object)
	published := finishDomain(h, next)
	if published.Get("error") != nil {
		t.Fatal(published.Get("error"))
	}
	newer := input.Copy()
	newer.Set("callId", "newer")
	if reply := finishDomain(h, newer); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	h = New(root, app, "user-1", nil)
	next.Set("recovering", true)
	recovered := finishDomain(h, next)
	if recovered.Get("error") != nil || string(j.Encode(recovered.Get("result"))) != string(j.Encode(published.Get("result"))) {
		t.Fatalf("lost tool result: %s", j.Encode(recovered))
	}
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/notes"))
	if err != nil || string(data) != "same\nsame\n" {
		t.Fatalf("tool append was repeated: %q %v", data, err)
	}
}
