package domains

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Port the old tool-step MCP alias, canonical authorization and ambiguity
// assertions through actual native actions, registry admission and selected MCP
// receipts. Only the physical MCP response is controlled.
func TestNativePlaybookMCPNamesPreserveLegacyResolution(t *testing.T) {
	for _, test := range []string{"legacy", "canonical", "denied", "ambiguous", "unknown", "helper-legacy", "helper-canonical", "helper-denied", "helper-raw-denied", "helper-ambiguous", "helper-unknown", "helper-builtin-only"} {
		t.Run(test, func(t *testing.T) {
			helper := strings.HasPrefix(test, "helper-")
			mode := strings.TrimPrefix(test, "helper-")
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("MCP step invoked inference") })
			h := f.pump.x.handler
			canonical, _, handle := mcpSelection("search", "find_items")
			handles := []any{handle}
			if mode == "ambiguous" {
				_, _, other := mcpSelection("other", "find_items")
				handles = append(handles, other)
			}
			calls := 0
			nativePlaybookMCPTransport(h, "physical", handles, func(effect *j.Object) (any, error) {
				selected := objectValue(effect.Get("selectedMcp"))
				if selected.Get("serverName") != "search" || selected.Get("rawToolName") != "find_items" || objectValue(selected.Get("handle")).Get("generation") != "original-generation" {
					return nil, fmt.Errorf("MCP selection changed: %s", j.Encode(effect))
				}
				var value any = selected.Get("handle")
				if effect.Get("kind") == "mcp-call" {
					calls++
					if !j.DeepEqual(effect.Get("args"), j.New("query", "Clara", "n", float64(2))) {
						t.Error("MCP request changed", string(j.Encode(effect)))
					}
					value = j.New("text", "found", "images", []any{})
				} else if effect.Get("kind") != "mcp-connect" {
					return nil, fmt.Errorf("Unexpected physical effect: %s", j.Encode(effect))
				}
				return value, nil
			})
			name := "find_items"
			if mode == "canonical" {
				name = canonical
			} else if mode == "unknown" {
				name = "missing_items"
			}
			step := j.New("id", "find", "type", "tool", "config", j.New("tool", name, "args", j.New("query", "Clara", "n", "2")))
			if helper {
				method := "tool"
				if mode == "builtin-only" {
					method = "toolResult"
				}
				dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
				if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte(fmt.Sprintf(`await %s(%s,{query:"Clara",n:"2"});`, method, j.Quote(name))), 0600); err != nil {
					t.Fatal(err)
				}
				step = j.New("id", "find", "type", "orchestrator", "config", j.New("file", "playbook.js"))
			}
			target := j.New("id", "mcp", "cwd", objectValue(f.request.Get("playbook")).Get("cwd"), "steps", []any{step})
			a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
			if err != nil {
				t.Fatal(err)
			}
			if mode == "denied" || mode == "raw-denied" {
				denied := canonical
				if mode == "raw-denied" {
					denied = name
				}
				a.settings.Set("toolPermissions", j.New("profiles", j.New("playbooks", j.New("default", "allow", "tools", j.New(denied, "deny")))))
			}
			output, failure := "", ""
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", []any{step}), playbooks.ExecutionHost{
				Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:complete" {
						output = stringValue(event.Get("output"))
					} else if event.Get("type") == "node:error" {
						failure = stringValue(event.Get("error"))
					}
					return nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			expected := map[string]string{"denied": "denied for Playbooks", "raw-denied": "denied for Playbooks", "ambiguous": "ambiguous", "unknown": "not found", "builtin-only": `Tool "find_items" does not return a structured result`}[mode]
			if expected != "" {
				if calls != 0 || !strings.Contains(failure, expected) {
					t.Fatal("MCP refusal changed or dispatched an effect", mode, calls, failure)
				}
			} else if calls != 1 || output != "found" || failure != "" {
				t.Fatal("MCP alias/canonical invocation changed", mode, calls, output, failure)
			}
			if mode == "raw-denied" {
				name, err := h.playbookInterpret("checkpoint-name", "run", "find", "")
				if err != nil {
					t.Fatal(err)
				}
				raw, err := os.ReadFile(filepath.Join(a.cwd, ".work", stringValue(name)))
				if err != nil || strings.Contains(string(raw), "call:0:run") {
					t.Fatal("an initial authorization refusal retained an uncertain tool intent", err, string(raw))
				}
			}
		})
	}
}

// Retain controlled MCP outcomes behind the actual native invocation owner.
func nativePlaybookMCPTransport(h *Handler, host string, handles []any, execute func(*j.Object) (any, error)) {
	var mu sync.Mutex
	physical := map[string]*j.Object{}
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			return j.New("handles", handles, "states", []any{}), nil
		}
		if action != "jobProvider" || strings.Contains(stringValue(q.Get("id")), "playbook-record:") || strings.Contains(stringValue(q.Get("id")), ":request:") || strings.HasSuffix(stringValue(q.Get("id")), ":playbook-javascript") {
			return original(ctx, action, user, args)
		}
		if q.Get("command") == "list" {
			return j.New("host", host, "calls", []any{}), nil
		}
		mu.Lock()
		defer mu.Unlock()
		id := stringValue(q.Get("id"))
		if q.Get("command") == "start" && physical[id] == nil {
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			value, err := execute(effect)
			if err != nil {
				return nil, err
			}
			physical[id] = j.New("host", host, "status", "done", "receipt", id, "value", value)
		}
		if q.Get("command") == "ack" {
			delete(physical, id)
		}
		if reply := physical[id]; reply != nil {
			return reply.Copy(), nil
		}
		return j.New("host", host, "status", "missing"), nil
	}
}
