package conversations

import (
	"fmt"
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

func TestToolPolicyTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/tool-policy.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for index, v := range arr(decoded) {
		c := obj(v)
		t.Run(fmt.Sprint(index), func(t *testing.T) {
			q := obj(clone(c.Get("q")))
			root := t.TempDir()
			q.Set("op", "autonomy")
			q.Set("action", "tool-policy")
			q.Set("directory", root)
			for _, v := range arr(q.Get("rows")) {
				r := obj(v)
				chat := testChat()
				m := obj(chat.Get("metadata"))
				m.Set("id", r.Get("id"))
				m.Set("meta", r.Get("meta"))
				chat.Set("messages", []any{})
				if _, err = Write(root, chat, true, "", ""); err != nil {
					t.Fatal(err)
				}
			}
			var reply *Object
			switch str(q.Get("command")) {
			case "filter":
				p := (&autonomyRequest{q: q, guard: New("directories", New(), "files", New())}).toolAccess()
				value, err := p.selectNames(arr(q.Get("names")))
				reply = New("value", value)
				if err != nil {
					reply.Set("error", err.Error())
				}
			case "builtin-group":
				reply = New("value", toolBuiltinGroup(str(q.Get("category"))))
			case "mcp-group":
				reply = New("value", toolMCPGroup(obj(q.Get("server"))))
			default:
				reply = obj(autonomy(q))
			}
			// The goal explicitly forbids missing metadata becoming permissive. The
			// immutable predecessor capture exposes controls in these two missing-row cases.
			scope := obj(q.Get("scope"))
			if q.Get("command") == "filter" && q.Has("rows") && len(arr(q.Get("rows"))) == 0 && IsInnerProfile(str(scope.Get("profile"))) {
				if len(arr(c.Get("value"))) == 0 {
					t.Fatal("Missing predecessor defect capture")
				}
				if reply.Get("error") != "Conversation metadata is unavailable; restore the record before authorizing private-session tools" {
					t.Fatalf("Missing metadata became permissive: %s", Encode(reply))
				}
				return
			}
			if c.Has("error") {
				if reply.Get("error") != c.Get("error") {
					t.Fatalf("errors: %s != %s", Encode(reply), Encode(c))
				}
			} else {
				expected := c.Get("value")
				if reply.Has("error") || string(Encode(reply.Get("value"))) != string(Encode(expected)) {
					t.Fatalf("result %s expected %s", Encode(reply), Encode(expected))
				}
			}
		})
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
