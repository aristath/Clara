package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookAgentsMatchActualSelectedTypeScriptRuntime(t *testing.T) {
	data, err := os.ReadFile("testdata/selected-agent-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	app, _ := filepath.Abs("../../..")
	for _, entry := range values(fixture.Get("captures")) {
		row := objectValue(entry)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			if err := os.MkdirAll(filepath.Join(root, "agents"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "agents/authored.md"), []byte("---\nname: Authored\ntemperature: 0.33\n---\nSelected agent instructions"), 0600); err != nil {
				t.Fatal(err)
			}
			h := New(root, app, "user-1", nil)
			defer h.Close()
			fields := j.New("callId", row.Get("label"), "agentRunner", true,
				"agentRuntime", fixture.Get("runtime"), "permissionScope", fixture.Get("scope"),
				"profile", "playbooks", "workspace", "/tmp/selected-workspace", "playbookId", "selected-playbook", "playbookRunId", "selected-run", "skills", fixture.Get("skills"))
			reply := h.InvokeTool(context.Background(), "user-1", "spawn_clara_agent", objectValue(row.Get("args")), fields)
			calls := []any{}
			for i := 0; i < 16 && reply.Get("error") == nil && objectValue(reply.Get("next")).Get("completed") == nil; i++ {
				q := objectValue(reply.Get("next"))
				if q == nil {
					break
				}
				resume := j.New("next", q)
				if effect := objectValue(q.Get("effect")); effect != nil {
					if effect.Get("kind") == "playbook-agent" {
						context := objectValue(effect.Get("context"))
						runtime := objectValue(context.Get("agentRuntime"))
						call := j.New("kind", "playbook-agent", "client", runtime.Get("client"), "model", runtime.Get("model"), "prompt", effect.Get("prompt"), "mcpHandles", runtime.Get("mcpHandles"), "workspace", context.Get("workspace"), "playbookId", context.Get("playbookId"), "playbookCwd", runtime.Get("playbookCwd"), "skills", context.Get("skills"), "scope", effect.Get("scope"))
						for _, field := range []string{"systemPrompt", "temperature", "reasoningEffort"} {
							if effect.Has(field) {
								call.Set(field, effect.Get(field))
							}
						}
						calls = append(calls, call)
						text := row.Get("result")
						if !row.Has("result") {
							text = "Selected result"
						}
						tools := row.Get("tools")
						if tools == nil {
							tools = []any{}
						}
						resume.Set("outcome", j.New("result", j.New("result", text, "toolsSeen", tools)))
					} else if effect.Get("kind") == "agent" && objectValue(effect.Get("options")).Get("agent") == "magi" {
						options := objectValue(effect.Get("options")).Copy().Merge(j.New("profile", "playbooks", "workspace", "/tmp/selected-workspace"))
						calls = append(calls, j.New("kind", "magi", "prompt", effect.Get("prompt"), "options", options))
						resume.Set("outcome", j.New("result", "Selected result"))
					} else {
						t.Fatal("Unexpected physical request", string(j.Encode(effect)))
					}
				}
				reply = h.InvokeTool(context.Background(), "user-1", "spawn_clara_agent", nil, resume)
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			if !j.DeepEqual(actual, row.Get("expected")) || !j.DeepEqual(calls, row.Get("calls")) {
				t.Fatalf("Native result %s calls %s; actual TS result %s calls %s", j.Encode(actual), j.Encode(calls), j.Encode(row.Get("expected")), j.Encode(row.Get("calls")))
			}
		})
	}
}
