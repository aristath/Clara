package domains

import (
	"context"
	"errors"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDirectMCPToolsPrepareOnlyAllowedServersAndKeepSchemasStable(t *testing.T) {
	for _, unavailable := range []bool{false, true} {
		t.Run(map[bool]string{false: "available", true: "unavailable"}[unavailable], func(t *testing.T) {
			handles := []any{}
			ensured := []string{}
			h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
				q := objectValue(args)
				if action != "contextProvider" || q.Get("provider") != "mcp-pool" {
					return nil, errors.New("unexpected callback")
				}
				if q.Get("operation") == "ensure" {
					name := stringValue(objectValue(q.Get("fields")).Get("name"))
					ensured = append(ensured, name)
					if unavailable {
						return nil, errors.New("offline")
					}
					handles = append(handles, j.New("name", name, "instructions", "Fixture server guidance.", "tools", []any{
						j.New("name", "lookup", "description", "Look up a record.", "inputSchema", j.New("type", "object", "properties", j.New("query", j.New("type", "string")), "required", []any{"query"})),
						j.New("name", "write", "description", "Write a record.", "inputSchema", j.New("type", "object")),
					}))
				}
				return j.Clone(j.New("handles", handles, "states", []any{})), nil
			})
			settings := j.New("mcpServers", []any{j.New("name", "example"), j.New("name", "denied")}, "toolPermissions", j.New("exposure", j.New("mcp__example__lookup", "exposed", "mcp__denied__secret", "exposed"), "profiles", j.New("chat", j.New("default", "allow", "tools", j.New("mcp__denied__secret", "deny")))))
			e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "direct", settings: settings, scope: j.New("profile", "chat", "settings", settings), toolContext: j.New("agentRunner", true)}
			definitions, err := e.definitions("visible")
			if err != nil {
				t.Fatal(err)
			}
			wire := string(j.Encode(definitions))
			if len(ensured) != 1 || ensured[0] != "example" || strings.Contains(wire, "mcp__example__write") || strings.Contains(wire, "mcp__denied__secret") {
				t.Fatal(ensured, wire)
			}
			if unavailable {
				if strings.Contains(wire, "mcp__example__lookup") {
					t.Fatal("offline tool was advertised")
				}
				return
			}
			if !strings.Contains(wire, "mcp__example__lookup") || !strings.Contains(e.contextGuides(definitions), "Fixture server guidance.") || !strings.Contains(wire, `"required":["query"]`) {
				t.Fatal(wire)
			}
			if err := e.complete([]any{"mcp__example__lookup"}); err != nil {
				t.Fatal(err)
			}
			again, err := e.definitions("visible")
			if err != nil || !j.DeepEqual(definitions, again) || len(ensured) != 1 {
				t.Fatal("direct call changed tool prefix", err, ensured, string(j.Encode(again)))
			}
		})
	}
}

func TestDirectSongyaToolsLoadUserTypesBeforeFirstRequest(t *testing.T) {
	schema := j.New("type", "object", "properties", j.New("type", j.New("type", "string", "enum", []any{"personal"})))
	types := 0
	handles := []any{j.New("name", "songya", "instructions", "Songya guide.", "tools", []any{j.New("name", "save_memory", "description", "Save memory.", "inputSchema", j.New("type", "object"))})}
	h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action != "contextProvider" || q.Get("provider") != "mcp-pool" {
			return nil, errors.New("unexpected callback")
		}
		if q.Get("operation") == "types" {
			types++
			return j.New("structuredContent", j.New("data", j.New("user", "user-1", "instructions", "Personal type guidance.", "write_schemas", j.New("save_memory", schema)))), nil
		}
		return j.New("handles", handles, "states", []any{}), nil
	})
	settings := j.New("mcpServers", []any{j.New("name", "songya")}, "toolPermissions", j.New("exposure", j.New("mcp__songya__save_memory", "exposed")))
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "songya-direct", settings: settings, scope: j.New("profile", "chat", "settings", settings), toolContext: j.New("agentRunner", true)}
	definitions, err := e.definitions("visible")
	if err != nil {
		t.Fatal(err)
	}
	var found *j.Object
	for _, v := range definitions {
		fn := objectValue(objectValue(v).Get("function"))
		if fn.Get("name") == "mcp__songya__save_memory" {
			found = fn
		}
	}
	if found == nil || !j.DeepEqual(found.Get("parameters"), schema) || strings.Contains(stringValue(found.Get("description")), "Songya guide.") || !strings.Contains(e.contextGuides(definitions), "Songya guide.\nPersonal type guidance.") || types != 1 {
		t.Fatal(string(j.Encode(definitions)), types)
	}
	if _, err := e.definitions("visible"); err != nil || types != 1 {
		t.Fatal("reloaded schema within the same request sequence", types, err)
	}
}
