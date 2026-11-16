package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"testing"
)

func TestToolDiscoveryKeepsGroupsFamiliesPermissionsAndUnavailableSources(t *testing.T) {
	bindings := []any{}
	for _, row := range []struct{ name, source, category, server string }{
		{"generate_image", "builtin", "Images", ""}, {"edit_image", "builtin", "Images", ""},
		{"read_file", "builtin", "Files", ""}, {"list_directory", "builtin", "Files", ""}, {"write_file", "builtin", "Files", ""}, {"run_shell", "builtin", "Files", ""},
		{"conversation_memory_read", "builtin", "Conversation memory", ""}, {"conversation_memory_write", "builtin", "Conversation memory", ""},
		{"read_chat_messages", "builtin", "Chat", ""}, {"create_chat", "builtin", "Chat", ""},
		{"event_query", "builtin", "Events", ""}, {"read_url", "builtin", "Web", ""},
		{"mcp__searxng__web_search", "mcp", "MCP", "searxng"}, {"mcp__searxng__other", "mcp", "MCP", "searxng"},
	} {
		bindings = append(bindings, New("name", row.name, "catalog", New("name", row.name, "source", row.source, "category", row.category, "serverName", row.server, "description", strings.Repeat("x", 700))))
	}
	q := New("userId", "user-1", "scope", New("profile", "chat", "settings", New()), "bindings", bindings, "servers", []any{New("name", "searxng"), New("name", "firefox"), New("name", "sentinel")}, "handles", []any{})
	owner := &Owner{}
	call := func(command string, fields *Object) *Object {
		t.Helper()
		reply := obj(owner.Call(q.Copy().Merge(fields).Merge(New("op", "autonomy", "action", "tool-policy", "command", command)), nil).Get("value"))
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
		return obj(reply.Get("value"))
	}
	initial := call("visible", New())
	if !j.DeepEqual(initial.Get("names"), []any{"generate_image", "edit_image"}) {
		t.Fatal("initial operational surface changed", string(Encode(initial)))
	}
	prepared := call("discover", New("args", New("group", " web "), "prepare", true))
	if len(arr(prepared.Get("servers"))) != 2 {
		t.Fatal("web discovery selected unrelated source", string(Encode(prepared)))
	}
	partial := call("discover", New("group", "web", "states", []any{New("name", "searxng", "status", "unavailable", "reason", "connection_refused"), New("name", "firefox", "status", "available")}))
	if partial.Get("status") != "partial" || partial.Get("complete") != false || len(arr(partial.Get("unavailable_sources"))) != 1 || len(j.CodeUnits(str(obj(arr(partial.Get("tools"))[0]).Get("description")))) != 500 {
		t.Fatal("partial discovery or bounded guide lost", string(Encode(partial)))
	}
	q.Set("handles", []any{New("name", "searxng")})
	complete := call("complete", New("called", []any{"mcp__searxng__web_search", "conversation_memory_read", "read_chat_messages"}, "discovered", []any{"read_chat_messages"}))
	if len(arr(complete.Get("discovered"))) != 0 {
		t.Fatal("completed discovery remained temporary")
	}
	q.Set("used", complete.Get("used"))
	owner = &Owner{}
	visible := string(Encode(call("visible", New("discovered", []any{"event_query"}))))
	for _, name := range []string{"mcp__searxng__other", "conversation_memory_write", "read_chat_messages", "event_query"} {
		if !strings.Contains(visible, `"`+name+`"`) {
			t.Fatal("retained family lost", name, visible)
		}
	}
	if strings.Contains(visible, `"create_chat"`) {
		t.Fatal("used chat tool retained unrelated operations")
	}
	profile := New("default", "allow", "tools", New("mcp__searxng__web_search", "deny"))
	obj(q.Get("scope")).Set("settings", New("toolPermissions", New("profiles", New("chat", profile))))
	if strings.Contains(string(Encode(call("visible", New()))), `"mcp__searxng__web_search"`) {
		t.Fatal("revoked used tool remained visible")
	}
	obj(profile.Get("tools")).Set("mcp__searxng__web_search", "allow")
	if !strings.Contains(string(Encode(call("visible", New()))), `"mcp__searxng__web_search"`) {
		t.Fatal("reauthorized tool disappeared")
	}
	profile.Set("default", "deny")
	q.Set("handles", []any{})
	if plan := call("discover", New("group", "web", "prepare", true)); len(arr(plan.Get("servers"))) != 1 || obj(arr(plan.Get("servers"))[0]).Get("name") != "searxng" {
		t.Fatal("permitted disconnected child lost discovery", string(Encode(plan)))
	}
	if unknown := call("discover", New("args", New("group", "unknown group"))); unknown.Get("status") != "unknown_group" {
		t.Fatal(string(Encode(unknown)))
	}
	for _, args := range []*Object{New("unknown", true), New("group", ""), New("group", nil), New("group", 3), New("group", New()), New("group", "web", "limit", 5)} {
		reply := obj(owner.Call(q.Copy().Merge(New("op", "autonomy", "action", "tool-policy", "command", "discover", "args", args)), nil).Get("value"))
		if !reply.Has("error") {
			t.Fatal("invalid discovery arguments accepted", string(Encode(args)))
		}
	}
}

func TestPrivateToolDiscoveryKeepsReadsAndExplicitDenials(t *testing.T) {
	for _, profile := range []string{"chat", "inner_thought", "inner_autonomy"} {
		tools := New("read_file", "deny")
		settings := New("toolPermissions", New("profiles", New(profile, New("tools", tools))))
		q := New("op", "autonomy", "action", "tool-policy", "command", "catalog", "scope", New("profile", profile, "settings", settings), "bindings", []any{New("name", "read_file", "catalog", New("source", "builtin", "category", "Files")), New("name", "list_directory", "catalog", New("source", "builtin", "category", "Files")), New("name", "write_file", "catalog", New("source", "builtin", "category", "Files")), New("name", "run_shell", "catalog", New("source", "builtin", "category", "Files"))})
		reply := obj((&Owner{}).Call(q, nil).Get("value"))
		value := arr(reply.Get("value"))
		if reply.Has("error") || !j.DeepEqual(value, []any{"list_directory"}) {
			t.Fatal("private defaults or explicit read denial changed", profile, string(Encode(reply)))
		}
	}
}
