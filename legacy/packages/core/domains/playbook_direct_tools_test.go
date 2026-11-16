package domains

import (
	"context"
	"errors"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookDirectSongyaToolsUseTheirSelectedGenerationAndUserSchemas(t *testing.T) {
	schema := j.New("type", "object", "properties", j.New("type", j.New("type", "string", "enum", []any{"personal"})))
	types := 0
	handles := []any{j.New("name", "songya", "generation", "original-generation", "instructions", "Songya guide.",
		"tools", []any{j.New("name", "save_memory", "description", "Save memory.", "inputSchema", j.New("type", "object"))})}
	h := settingsApplication(t, func(_ context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action != "contextProvider" || q.Get("provider") != "mcp-pool" || q.Get("operation") != "types" {
			return nil, errors.New("pinned playbook must not acquire or select another MCP connection")
		}
		if user != "user-1" || objectValue(objectValue(q.Get("fields")).Get("handle")).Get("generation") != "original-generation" {
			t.Fatal("types crossed the original user/generation boundary", user, string(j.Encode(q)))
		}
		types++
		return j.New("structuredContent", j.New("data", j.New("user", "user-1", "instructions", "Personal type guidance.", "write_schemas", j.New("save_memory", schema)))), nil
	})
	// This is the selected snapshot supplied by nativePlaybookModel: connection
	// configuration is deliberately absent; its original handles remain pinned.
	settings := j.New("mcpServers", []any{}, "toolPermissions", j.New("exposure", j.New("mcp__songya__save_memory", "exposed")))
	e := &chatExposure{h: h, ctx: t.Context(), user: "user-1", settings: settings,
		scope: j.New("profile", "playbooks", "settings", settings), toolContext: j.New("agentRunner", true, "profile", "playbooks"), pinned: true, handles: handles}
	first, err := e.definitions("visible")
	if err != nil {
		t.Fatal(err)
	}
	var found *j.Object
	for _, value := range first {
		function := objectValue(objectValue(value).Get("function"))
		if function.Get("name") == "mcp__songya__save_memory" {
			found = function
		}
	}
	if found == nil || !j.DeepEqual(found.Get("parameters"), schema) || strings.Contains(stringValue(found.Get("description")), "Songya guide.") || !strings.Contains(e.contextGuides(first), "Songya guide.\nPersonal type guidance.") || types != 1 {
		t.Fatal("selected playbook omitted original user schemas or guidance", types, string(j.Encode(first)))
	}
	if err := e.complete([]any{"mcp__songya__save_memory"}); err != nil {
		t.Fatal(err)
	}
	again, err := e.definitions("visible")
	if err != nil || !j.DeepEqual(first, again) || types != 1 {
		t.Fatal("direct playbook call changed schemas or reselected its connection", types, err, string(j.Encode(again)))
	}
}
