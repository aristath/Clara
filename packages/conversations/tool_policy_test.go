package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCreateChatDiscoveryAndExecutionNeedPermissionWithoutAdvancedTools(t *testing.T) {
	root, _ := readStateFixture(t)
	for _, allowed := range []bool{true, false} {
		profile := New("default", "allow", "tools", New())
		if !allowed {
			obj(profile.Get("tools")).Set("create_chat", "deny")
		}
		q := New("directory", root, "userId", "user-1", "sessionId", "chat", "scope", New("profile", "chat", "sessionId", "chat", "settings", New("toolPermissions", New("profiles", New("chat", profile)))), "bindings", []any{New("name", "create_chat", "catalog", New("name", "create_chat", "source", "builtin", "category", "Chat"))}, "servers", []any{}, "handles", []any{})
		c := autonomyClient{t: t}
		for _, command := range []string{"catalog", "discover", "visible"} {
			value := c.ok("tool-policy", q.Copy().Merge(New("command", command, "group", "chat", "used", []any{"create_chat"})))
			if strings.Contains(string(Encode(value)), "create_chat") != allowed {
				t.Fatal("create_chat discovery diverged from permission", allowed, command, string(Encode(value)))
			}
		}
		if reply := c.call("tool-policy", q.Copy().Merge(New("command", "authorize", "name", "create_chat"))); reply.Has("error") == allowed {
			t.Fatal("advanced-tools setting or discovery bypassed permission", allowed, string(Encode(reply)))
		}
	}
}

func TestFollowUpDiscoveryUsesCanonicalConversationEligibilityAtEveryStage(t *testing.T) {
	for _, kind := range []string{"normal", "damaged-follow-up", "locked", "inner", "autonomy", "reminder", "worker"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			chat := testChat()
			meta := obj(obj(chat.Get("metadata")).Get("meta"))
			profile := "chat"
			switch kind {
			case "damaged-follow-up":
				chat.Ensure("state").Set("followUp", false)
			case "locked":
				meta.Set("privacy", New("private", true))
			case "inner":
				profile = "inner_thought"
				meta.Set("system", New("kind", "inner_thought", "ownerUserId", "clara"))
			case "worker":
				meta.Set("system", New("kind", "worker", "jobId", "branch", "ownerUserId", "user-1", "profile", "chat"))
			case "autonomy", "reminder":
				autonomy := "generic"
				if kind == "reminder" {
					autonomy = "user"
				} else {
					profile = "inner_autonomy"
				}
				meta.Set("system", New("kind", "autonomy", "autonomyKind", autonomy, "ownerUserId", "user-1"))
			}
			if _, err := Write(root, chat, true, "", ""); err != nil {
				t.Fatal(err)
			}
			q := New("directory", root, "sessionId", "chat", "userId", "user-1", "scope", New("profile", profile, "sessionId", "chat", "settings", New()), "bindings", []any{New("name", "chat_follow_up", "catalog", New("name", "chat_follow_up", "source", "builtin", "category", "Chat"))}, "servers", []any{}, "handles", []any{})
			c := autonomyClient{t: t}
			eligible := kind == "normal" || kind == "damaged-follow-up"
			for _, command := range []string{"catalog", "discover", "visible", "complete", "visible"} {
				fields := q.Copy().Merge(New("command", command, "group", "chat"))
				if command == "visible" {
					fields.Set("used", []any{"chat_follow_up"})
				}
				if command == "complete" {
					fields.Set("called", []any{"chat_follow_up"})
				}
				value := c.ok("tool-policy", fields)
				if strings.Contains(string(Encode(value)), "chat_follow_up") != eligible {
					t.Fatal("follow-up eligibility changed during discovery/completion", command, string(Encode(value)))
				}
			}
		})
	}
}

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

func TestPrivatePlaybookPolicyKeepsEditableMediaCapabilitiesAndRejectsArbitraryScripts(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "playbook.js")
	if err := os.WriteFile(path, []byte("// Reviewed editable workflow"), 0600); err != nil {
		t.Fatal(err)
	}
	playbook := New("id", "generate-clara-image", "runAs", "caller", "playbookDir", root, "steps", []any{New("type", "orchestrator", "file", "playbook.js")})
	request := New("op", "autonomy", "action", "tool-policy", "command", "authorize-playbook", "scope", New("profile", "inner_autonomy", "settings", New()), "playbook", playbook)
	if result := obj(autonomy(request)); result.Has("error") {
		t.Fatal("Media capability was lost", string(Encode(result)))
	}
	if err := os.WriteFile(path, []byte("// User edited the workflow"), 0600); err != nil {
		t.Fatal(err)
	}
	if result := obj(autonomy(request)); result.Has("error") {
		t.Fatal("Workflow edit changed native capability authorization", string(Encode(result)))
	}
	obj(request.Get("scope")).Set("profile", "inner_thought")
	if result := obj(autonomy(request)); !result.Has("error") {
		t.Fatal("Thought profile acquired media capability")
	}
	obj(request.Get("scope")).Set("profile", "inner_autonomy")
	playbook.Set("id", "arbitrary")
	if result := obj(autonomy(request)); !strings.Contains(str(result.Get("error")), "Arbitrary") {
		t.Fatal("Arbitrary scripts escaped private capabilities", string(Encode(result)))
	}
}
