package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestToolAuthorizationRetainsAnUnavailableSourceForAnyTool(t *testing.T) {
	root, _ := readStateFixture(t)
	owner := &Owner{}
	scope := New("profile", "chat", "sessionId", "chat", "settings", New("toolPermissions", New("profiles", New("chat", New("default", "allow")))))
	request := New("op", "autonomy", "action", "tool-policy", "command", "authorize", "directory", root, "userId", "user-1", "scope", scope, "name", "mcp__fixture__read")
	authorize := func(o *Owner, checkpoint *Object) *Object { return obj(o.Call(request, checkpoint).Get("value")) }
	if reply := authorize(owner, nil); reply.Get("error") != nil {
		t.Fatal(string(Encode(reply)))
	}
	checkpoint := owner.Checkpoint()
	path := filepath.Join(root, "chat.md")
	if err := os.Rename(path, path+"-held"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(path+"-held", path)
	replacement := &Owner{}
	if reply := authorize(replacement, checkpoint); reply.Get("storage") != true || reply.Get("error") == nil {
		t.Fatal("Unavailable source authorized another action", string(Encode(reply)))
	}
	if err := os.Rename(path+"-held", path); err != nil {
		t.Fatal(err)
	}
	if reply := authorize(replacement, nil); reply.Get("error") != nil {
		t.Fatal("Source repair did not restore authorization", string(Encode(reply)))
	}
	scope.Set("settings", New("toolPermissions", New("profiles", New("chat", New("default", "allow", "tools", New("mcp__fixture__read", "deny"))))))
	if reply := authorize(replacement, nil); reply.Get("error") == nil || reply.Get("storage") == true {
		t.Fatal("Repaired source bypassed the current denial", string(Encode(reply)))
	}
	scope.Set("settings", New("toolPermissions", New("profiles", New("chat", New("default", "allow")))))
	deleted := replacement.Call(New("op", "autonomy", "action", "mutation", "command", "delete", "directory", root, "sessionId", "chat", "now", float64(2000)), nil)
	if obj(deleted.Get("value")).Get("error") != nil {
		t.Fatal(string(Encode(deleted)))
	}
	if reply := authorize(replacement, nil); reply.Get("storage") == true || !strings.Contains(str(reply.Get("error")), "deleted") {
		t.Fatal("Explicit deletion became permission or an unavailable source", string(Encode(reply)))
	}
	if _, err := Write(root, testChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	if reply := authorize(replacement, nil); reply.Get("error") != nil {
		t.Fatal("An older deletion rejected the current conversation", string(Encode(reply)))
	}
}

func TestExposedToolsStillRequireAccessAndDoNotExposeTheirWholeFamily(t *testing.T) {
	name, other := "mcp__example__lookup", "mcp__example__write"
	profile := New("default", "allow", "tools", New())
	q := New("command", "visible", "scope", New("profile", "chat", "settings", New("toolPermissions", New("exposure", New(name, "exposed"), "profiles", New("chat", profile)))), "bindings", []any{
		New("name", name, "catalog", New("source", "mcp", "serverName", "example", "category", "MCP")),
		New("name", other, "catalog", New("source", "mcp", "serverName", "example", "category", "MCP")),
	}, "servers", []any{New("name", "example")}, "handles", []any{New("name", "example")})
	a := &autonomyRequest{q: q}
	visible, err := a.toolPolicy()
	if err != nil {
		t.Fatal(err)
	}
	if names := arr(obj(visible).Get("names")); len(names) != 1 || names[0] != name {
		t.Fatal(string(Encode(visible)))
	}
	q.Set("command", "complete")
	q.Set("called", []any{name})
	complete, err := a.toolPolicy()
	if err != nil {
		t.Fatal(err)
	}
	if used := arr(obj(complete).Get("used")); len(used) != 1 || used[0] != name {
		t.Fatal("direct call exposed unrelated tools", string(Encode(complete)))
	}
	for _, id := range []string{"chat", "playbooks", "inner_thought", "inner_autonomy"} {
		obj(q.Get("scope")).Set("profile", id)
		q.Set("command", "visible")
		visible, err = a.toolPolicy()
		if err != nil || (len(arr(obj(visible).Get("names"))) != 1 || arr(obj(visible).Get("names"))[0] != name) {
			t.Fatal("global exposure missing for profile", id, visible, err)
		}
	}
	obj(q.Get("scope")).Set("profile", "chat")
	obj(profile.Get("tools")).Set(name, "deny")
	q.Set("command", "visible")
	visible, err = a.toolPolicy()
	if err != nil || len(arr(obj(visible).Get("names"))) != 0 {
		t.Fatal("exposure granted permission", visible, err)
	}
	q.Set("command", "authorize")
	q.Set("name", name)
	if _, err := a.toolPolicy(); err == nil {
		t.Fatal("denied exposed tool was callable")
	}
}
