package domains

import (
	"bytes"
	"context"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestConversationHTTPPreferencesKeepCanonicalMetadataAndProfileIsolation(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", func(context.Context, string, string, any) (any, error) { return j.New(), nil })
	t.Cleanup(h.Close)
	call := func(method, path, user string, input any, status int) any {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, bytes.NewReader(j.Encode(input))), user, false) || w.Code != status {
			t.Fatal(method, path, w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	session := objectValue(call("POST", "/api/sessions", "user-1", j.New(), 201))
	path := "/api/sessions/" + stringValue(session.Get("id"))
	if session.Get("name") != "New chat" || session.Get("name_source") != "pending" {
		t.Fatal("unnamed chat changed", string(j.Encode(session)))
	}
	other := objectValue(call("POST", "/api/sessions", "user-1", j.New("name", "Other"), 201))
	otherPath := "/api/sessions/" + stringValue(other.Get("id"))
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", session.Get("id"), "userId", "user-1")
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(objectValue(chat.Get("metadata")).Get("meta")).Set("custom", j.New("kept", true))
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	for _, row := range []struct {
		key   string
		value any
	}{{"chat_brain", "subconscious"}, {"chat_brain", "normal"}, {"reasoning_effort", "off"}, {"reasoning_effort", "low"}, {"reasoning_effort", nil}, {"advanced_tools_enabled", true}, {"advanced_tools_enabled", false}, {"agent_id", "magi"}, {"agent_id", nil}} {
		result := objectValue(call("PUT", path, "user-1", j.New(row.key, row.value), 200))
		if !j.DeepEqual(result.Get(row.key), row.value) {
			t.Fatal("preference was not returned", row.key, string(j.Encode(result)))
		}
	}
	for key, invalid := range map[string][]any{"chat_brain": {"subconcious", "", 1, nil, true, j.New(), []any{}}, "reasoning_effort": {"", 1, []any{}, j.New()}, "advanced_tools_enabled": {"true", 1, nil}, "agent_id": {123}, "name": {j.New("bad", true)}, "archived": {"yes"}, "listening_mode": {"other", true, nil}} {
		for _, value := range invalid {
			call("PUT", path, "user-1", j.New(key, value), 400)
		}
	}
	chat, err = h.contextDocument(fields)
	if err != nil || !j.DeepEqual(objectValue(objectValue(chat.Get("metadata")).Get("meta")).Get("custom"), j.New("kept", true)) {
		t.Fatal("preference edit lost unrelated metadata", err)
	}
	call("GET", path, "user-2", nil, 404)
	call("PUT", path, "user-1", j.New("listening_mode", "wake"), 200)
	call("PUT", otherPath, "user-1", j.New("listening_mode", "always-on"), 200)
	if objectValue(call("GET", path, "user-1", nil, 200)).Get("listening_mode") != "disabled" {
		t.Fatal("two listening conversation owners")
	}
	call("PUT", otherPath, "user-1", j.New("archived", true), 200)
	call("PUT", otherPath, "user-1", j.New("listening_mode", "wake"), 400)
	call("PUT", otherPath, "user-1", j.New("archived", false), 200)
	if objectValue(call("GET", otherPath, "user-1", nil, 200)).Get("listening_mode") != "disabled" {
		t.Fatal("unarchive restarted capture")
	}
	call("POST", path+"/privacy", "user-1", j.New("password", "synthetic"), 200)
	for _, changes := range []*j.Object{j.New("listening_mode", "always-on"), j.New("advanced_tools_enabled", true), j.New("chat_brain", "subconscious")} {
		call("PUT", path, "user-1", changes, 423)
	}
	call("POST", path+"/unlock", "user-1", j.New("password", "synthetic"), 200)
	call("PUT", path, "user-1", j.New("name", "  Portfolio review  "), 200)
	if value := objectValue(call("GET", path, "user-1", nil, 200)); value.Get("name") != "Portfolio review" || value.Get("name_source") != "manual" {
		t.Fatal(string(j.Encode(value)))
	}
}

func TestConversationHTTPListsLimitsListeningAndReceiptValidation(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	directory := filepath.Join(h.root, "users/user-1/chats")
	for index, id := range []string{"active-1", "archived-1", "system_notifications"} {
		archived := any(nil)
		if id == "archived-1" {
			archived = float64(3000)
		}
		chat := j.New("metadata", j.New("format", 2, "id", id, "name", id, "name_source", "manual", "created_at", 1000, "updated_at", float64(1000*(index+1)), "agent_id", nil, "archived_at", archived, "meta", j.New("listening_mode", map[string]string{"active-1": "always-on", "archived-1": "wake", "system_notifications": "disabled"}[id])), "messages", []any{})
		if reply := h.conversations.Call(j.New("op", "write", "directory", directory, "chat", chat, "create", true), nil); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	for _, row := range []struct {
		query string
		ids   []any
		more  string
	}{{"", []any{"system_notifications", "active-1"}, "false"}, {"?archived=1", []any{"archived-1"}, "false"}, {"?limit=1", []any{"system_notifications"}, "true"}, {"?limit=1.9", []any{"system_notifications"}, "true"}, {"?limit=invalid", []any{"system_notifications", "active-1"}, "false"}, {"?listening=1&limit=1", []any{"active-1"}, "false"}, {"?archived=1&listening=true&limit=1", []any{}, "false"}} {
		w := nativePlaybookRequest(t, h, "GET", "/api/sessions"+row.query, "", "user-1", false)
		value, err := j.Decode(w.Body.Bytes())
		ids := []any{}
		for _, v := range values(value) {
			ids = append(ids, objectValue(v).Get("id"))
		}
		if w.Code != 200 || err != nil || !j.DeepEqual(ids, row.ids) || w.Header().Get("X-Clara-Has-More") != row.more {
			t.Fatal("session list/limit contract changed", row.query, w.Code, w.Header(), w.Body.String(), err)
		}
	}
	for _, input := range []*j.Object{j.New("messages", "wrong"), j.New("messages", []any{nil}), j.New("messages", []any{j.New("id", -1, "token", strings.Repeat("a", 64))}), j.New("messages", []any{j.New("id", 1, "token", "invalid")})} {
		w := nativePlaybookRequest(t, h, "POST", "/api/sessions/active-1/read", string(j.Encode(input)), "user-1", false)
		if w.Code != 400 {
			t.Fatal("invalid receipt accepted", w.Code, w.Body.String())
		}
	}
	for _, path := range []string{"/api/sessions/active-1/context-summaries", "/api/sessions/active-1/compaction"} {
		method := "GET"
		if strings.HasSuffix(path, "compaction") {
			method = "POST"
		}
		w := nativePlaybookRequest(t, h, method, path, "", "user-1", false)
		if path == "/api/sessions/active-1/context-summaries" && w.Body.String() != "[]" || path == "/api/sessions/active-1/compaction" && (w.Code != 202 || !strings.Contains(w.Body.String(), `"queued":false`)) {
			t.Fatal("opening chat triggered summary work", w.Code, w.Body.String())
		}
	}
	w := nativePlaybookRequest(t, h, "POST", "/api/sessions/active-1/compact", "", "user-1", false)
	if w.Code != 410 {
		t.Fatal("retired compact path became active", w.Code, w.Body.String())
	}
}
