package conversations

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testChat() *Object {
	return New("metadata", New("format", 2, "id", "chat", "name", "Original", "name_source", "manual", "created_at", 1000, "updated_at", 1000, "agent_id", nil, "archived_at", nil, "meta", New()), "messages", []any{New("id", 1, "session_id", "chat", "role", "user", "created_at", 1000, "state", "final", "content", New("version", 1, "parts", []any{New("type", "text", "text", "Exact words\n<!-- clara:message -->\n🌿")}))})
}

func TestSerializationPreservesCallerData(t *testing.T) {
	args, result := New("query", "basil"), New("ok", true, "text", "Exact result 🌿")
	action := New("meta", New("id", "job", "owner", New("runId", "run"), "callId", "call", "summary", JobSummary(args, result)),
		"payloads", New("args.json", New("revision", 0, "value", args), "result.json", New("revision", 1, "value", result),
			"checkpoint.json", New("revision", 1, "value", New("nested", []any{"retained"}))))
	before := string(Encode(action))
	text, err := SerializeAction("job", action)
	if err != nil {
		t.Fatal(err)
	}
	if string(Encode(action)) != before {
		t.Fatal("action serialization changed its input")
	}
	blocks, err := Blocks(text)
	if err != nil {
		t.Fatal(err)
	}
	block := obj(blocks[0])
	parsed, err := ParseAction(obj(block.Get("metadata")), str(block.Get("body")))
	if err != nil || obj(obj(parsed.Get("meta")).Get("summary")).Get("outcomePreview") != "Exact result 🌿" {
		t.Fatalf("lost result summary: %v", err)
	}
	chat := testChat()
	chat.Set("actions", New("job", action))
	before = string(Encode(chat))
	root := t.TempDir()
	if _, err = Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	if string(Encode(chat)) != before {
		t.Fatal("write changed its input")
	}
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(row.Get("chat"))
	before = string(Encode(chat))
	if _, err = Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if string(Encode(chat)) != before {
		t.Fatal("write changed the previously read document")
	}
}

func TestStoreRevisionsAndMoves(t *testing.T) {
	directory := t.TempDir()
	chat := testChat()
	receipt, e := Write(directory, chat, true, "", "")
	if e != nil {
		t.Fatal(e)
	}
	original, e := Read(directory, "chat")
	if e != nil {
		t.Fatal(e)
	}
	current := obj(clone(original.Get("chat")))
	obj(current.Get("metadata")).Set("archived_at", 123)
	obj(current.Get("metadata")).Set("updated_at", 2000)
	if _, e = Write(directory, current, false, "", str(receipt.Get("fingerprint"))); e != nil {
		t.Fatal(e)
	}
	path, e := Path(directory, "chat")
	if e != nil || path != filepath.Join(directory, "archived", "chat.md") {
		t.Fatalf("path %s: %v", path, e)
	}
	if _, e = Write(directory, obj(original.Get("chat")), false, "", str(original.Get("fingerprint"))); e == nil || !strings.Contains(e.Error(), "concurrently") {
		t.Fatalf("stale write: %v", e)
	}
	stored, e := Read(directory, "chat")
	if e != nil {
		t.Fatal(e)
	}
	if got := str(obj(arr(obj(stored.Get("chat")).Get("messages"))[0]).Get("session_id")); got != "chat" {
		t.Fatal(got)
	}
	names, _ := os.ReadDir(filepath.Dir(path))
	if len(names) != 1 || names[0].Name() != "chat.md" {
		t.Fatal(names)
	}
}
func TestManualEditAndFailedPublication(t *testing.T) {
	directory := t.TempDir()
	if _, e := Write(directory, testChat(), true, "", ""); e != nil {
		t.Fatal(e)
	}
	saved, e := Read(directory, "chat")
	if e != nil {
		t.Fatal(e)
	}
	path, _ := Path(directory, "chat")
	before, _ := os.ReadFile(path)
	if e = os.WriteFile(path, []byte(strings.Replace(string(before), "Original", "External", 1)), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = Write(directory, obj(saved.Get("chat")), false, "", str(saved.Get("fingerprint"))); e == nil {
		t.Fatal("accepted stale manual edit")
	}
	latest, _ := Read(directory, "chat")
	if e = os.Chmod(directory, 0500); e != nil {
		t.Fatal(e)
	}
	defer os.Chmod(directory, 0700)
	_, err := Write(directory, obj(latest.Get("chat")), false, "", str(latest.Get("fingerprint")))
	if err == nil && os.Geteuid() != 0 {
		t.Fatal("write unexpectedly succeeded")
	}
	after, _ := os.ReadFile(path)
	if !strings.Contains(string(after), "External") {
		t.Fatal("failed publication changed the transcript")
	}
}
func TestPathsAndSequence(t *testing.T) {
	directory := t.TempDir()
	if _, e := Path(directory, "../escape"); e == nil {
		t.Fatal("accepted traversal")
	}
	if _, e := Write(directory, testChat(), true, "", ""); e != nil {
		t.Fatal(e)
	}
	v, e := runStore(New("op", "next-id", "directory", directory))
	if e != nil || v != float64(2) {
		t.Fatalf("allocated %v: %v", v, e)
	}
	path, _ := Path(directory, "chat")
	if e = os.Symlink(path, filepath.Join(directory, "linked.md")); e != nil {
		t.Fatal(e)
	}
	if _, e = Read(directory, "linked"); e == nil {
		t.Fatal("read a symlink")
	}
	if e = os.Remove(path); e != nil {
		t.Fatal(e)
	}
	v, e = runStore(New("op", "next-id", "directory", directory))
	if e != nil || v != float64(3) {
		t.Fatalf("reused deleted ID: %v, %v", v, e)
	}
}
func TestJSONOrderAndUTF16(t *testing.T) {
	for _, s := range []string{`{"z":1,"a":2,"2":3,"1":4,"nested":{"z":0,"a":1}}`, `{"text":"hi\ud800there","low":"\udfff","pair":"🌿"}`} {
		v, e := Decode([]byte(s))
		if e != nil {
			t.Fatal(e)
		}
		again, e := Decode(Encode(v))
		if e != nil || !reflectEqual(v, again) {
			t.Fatalf("lost JSON value: %s", Encode(v))
		}
	}
	v, _ := Decode([]byte(`{"z":1,"a":2}`))
	if string(Encode(v)) != `{"z":1,"a":2}` {
		t.Fatal("reordered JSON keys")
	}
	if quote(sliceUTF16("a🌿b", 0, 2)) != `"a\ud83c"` {
		t.Fatal("changed UTF-16 slicing")
	}
}
func reflectEqual(a, b any) bool { return string(Encode(a)) == string(Encode(b)) }

func TestDiskUTF8MatchesNode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "text")
	for _, c := range []struct {
		input []byte
		want  string
	}{{[]byte{0xe2, 0x82}, "�"}, {[]byte{0xff, 0xff}, "��"}, {[]byte{0xed, 0xa0, 0x80}, "���"}, {[]byte{0xef, 0xbb, 0xbf, 'a'}, "\ufeffa"}} {
		if e := os.WriteFile(path, c.input, 0600); e != nil {
			t.Fatal(e)
		}
		got, e := readText(path)
		if e != nil || got != c.want {
			t.Fatalf("%x: got %q, want %q: %v", c.input, got, c.want, e)
		}
	}
}

func TestRevisionComparisonMatchesJavaScript(t *testing.T) {
	root := t.TempDir()
	if _, e := Write(root, testChat(), true, "", ""); e != nil {
		t.Fatal(e)
	}
	path, _ := Path(root, "chat")
	text, _ := os.ReadFile(path)
	text = []byte(strings.Replace(string(text), `"revision":1`, `"revision":"old"`, 1))
	if e := os.WriteFile(path, text, 0600); e != nil {
		t.Fatal(e)
	}
	row, e := Read(root, "chat")
	if e != nil {
		t.Fatal(e)
	}
	chat := obj(clone(row.Get("chat")))
	obj(chat.Get("metadata")).Set("revision", "different")
	if _, e = Write(root, chat, false, "", str(row.Get("fingerprint"))); e == nil || !strings.Contains(e.Error(), "concurrently") {
		t.Fatalf("accepted different string revisions: %v", e)
	}
	unchanged, _ := os.ReadFile(path)
	if string(unchanged) != string(text) {
		t.Fatal("rejected revision changed the file")
	}
	obj(chat.Get("metadata")).Set("revision", "old")
	receipt, e := Write(root, chat, false, "", str(row.Get("fingerprint")))
	if e != nil {
		t.Fatal(e)
	}
	if receipt.Get("revision") != "old1" {
		t.Fatalf("changed JavaScript increment: %v", receipt.Get("revision"))
	}
}

func TestCounterNumberSyntaxMatchesJavaScript(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, ".message-sequence")
	for _, text := range []string{"1_0", "0x1_0", "0b1_0", "0x1p4", "1p4", "1e+", "NaN", "Inf", "+0x1", "\u00851"} {
		if e := os.WriteFile(path, []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := runStore(New("op", "next-id", "directory", root)); e == nil || e.Error() != "Invalid message sequence" {
			t.Fatalf("counter %q: %v", text, e)
		}
		got, _ := os.ReadFile(path)
		if string(got) != text {
			t.Fatal("invalid counter was modified")
		}
	}
	for _, text := range []string{"10", "+10", "1e1", "1.0e1", "0xa", "0b1010", "0o12", "\ufeff10\u00a0"} {
		if e := os.WriteFile(path, []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
		v, e := runStore(New("op", "next-id", "directory", root))
		if e != nil || v != float64(11) {
			t.Fatalf("counter %q: %v, %v", text, v, e)
		}
	}
}

func TestCanonicalDocumentCacheMatchesPublishedUTF8AndExplicitRepair(t *testing.T) {
	root := t.TempDir()
	if _, err := Write(root, testChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	path, err := Path(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	check := func() *Object {
		t.Helper()
		row, err := Read(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := Parse(string(data))
		if err != nil || string(Encode(parsed)) != string(Encode(obj(row.Get("chat")))) {
			t.Fatal("Cached document differs from its published source", err, string(Encode(row)))
		}
		return row
	}
	row := check()
	chat := obj(clone(row.Get("chat")))
	chat.Set("note", "Unpaired surrogate: "+fromUnits([]uint16{0xdfff}))
	chat.Set("messages", append(arr(chat.Get("messages")), New("id", 99, "session_id", "chat", "role", "assistant", "created_at", 2000, "state", "final", "content", New("version", 1, "parts", []any{New("type", "text", "text", "Reply", "source", "speech")}))))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	row = check()
	if obj(row.Get("chat")).Get("note") != "Unpaired surrogate: �" {
		t.Fatal("Cache retained bytes that were not published", str(obj(row.Get("chat")).Get("note")))
	}
	chat = obj(clone(row.Get("chat")))
	chat.Set("messages", arr(chat.Get("messages"))[:1])
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	row = check()
	stale := obj(clone(row.Get("chat")))
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	edited := strings.Replace(string(data), `"name":"Original"`, `"name":"External"`, 1)
	if err := os.WriteFile(path, []byte(edited), 0600); err != nil {
		t.Fatal(err)
	}
	stale.Set("note", "Stale update")
	if _, err := Write(root, stale, false, "", str(row.Get("fingerprint"))); err == nil {
		t.Fatal("Cached snapshot overwrote a newer external edit")
	}
	row = check()
	repaired := obj(clone(row.Get("chat")))
	damaged := strings.Replace(edited, `"role":"user"`, `"role":`, 1)
	if err := os.WriteFile(path, []byte(damaged), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(root, "chat"); err == nil {
		t.Fatal("Malformed source silently became cached healthy data")
	}
	observation, err := Fingerprint(path)
	if err != nil {
		t.Fatal(err)
	}
	sha := fmt.Sprintf("%x", sha256.Sum256([]byte(damaged)))
	if _, err := Write(root, repaired, false, sha, observation); err != nil {
		t.Fatal("Explicit repair of the exact observed source failed", err)
	}
	if row := check(); obj(obj(row.Get("chat")).Get("metadata")).Get("name") != "External" {
		t.Fatal("Repair lost the external edit")
	}
}
