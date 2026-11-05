package conversations

import (
	"fmt"
	"os"
	"testing"
)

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
			if q.Get("command") == "filter" && q.Has("rows") && len(arr(q.Get("rows"))) == 0 && innerToolProfile(str(scope.Get("profile"))) {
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
