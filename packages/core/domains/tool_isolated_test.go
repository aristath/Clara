package domains

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestIsolatedToolMatchesActualTypeScriptPreparationAndOutcomes(t *testing.T) {
	data, err := os.ReadFile("testdata/isolated-agent-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	originalApp, _ := filepath.Abs("../../..")
	for _, value := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			var metadata atomic.Int32
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				metadata.Add(1)
				if r.Header.Get("Authorization") != "Bearer controlled-fixture-key" {
					t.Error("Metadata did not use the selected model connection")
				}
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/api/models":
					fmt.Fprint(w, `[{"id":"fixture-model","context":200000}]`)
				case "/api/aliases":
					fmt.Fprint(w, `[]`)
				default:
					t.Errorf("Unexpected model request before the physical effect: %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			t.Cleanup(api.Close)
			app, root := t.TempDir(), t.TempDir()
			for _, name := range []string{"tools/registry.json", "llm-strings.json"} {
				bytes, err := os.ReadFile(filepath.Join(originalApp, "data", name))
				if err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(app, "data", name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, bytes, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if agent := objectValue(row.Get("agent")); agent != nil {
				path := filepath.Join(app, "data/agents/tester.md")
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				text := "---\nname: Tester\ntemperature: 0.3\n---\n" + stringValue(agent.Get("systemPrompt"))
				if err := os.WriteFile(path, []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(root, app, "user-1", nil)
			t.Cleanup(h.Close)
			settings := objectValue(row.Get("settings")).Copy().Merge(j.New("llmBaseUrl", api.URL+"/v1"))
			if saved := h.setting("user-1", "save-device", settings); saved.Get("error") != nil {
				t.Fatal(string(j.Encode(saved)))
			}
			request := j.New("callId", "captured-isolated-agent")
			var reply *j.Object
			if row.Get("mode") == "callback" {
				q := j.New("domain", "tool", "op", "spawn_agent", "user", "user-1", "args", row.Get("args"), "callId", "captured-isolated-agent", "toolInvocation", j.New("user", "user-1", "name", "spawn_agent"))
				reply = h.beginIsolatedTool(context.Background(), q)
			} else {
				reply = h.InvokeTool(context.Background(), "user-1", "spawn_agent", objectValue(row.Get("args")), request)
			}
			calls := []any{}
			if effect := objectValue(objectValue(reply.Get("next")).Get("effect")); effect != nil {
				if effect.Get("kind") != "model-completion" {
					t.Fatal(string(j.Encode(reply)))
				}
				call := j.Clone(effect.Without("kind")).(*j.Object)
				objectValue(call.Get("client")).Set("baseURL", objectValue(row.Get("settings")).Get("llmBaseUrl"))
				calls = append(calls, call)
				outcome := j.New("result", row.Get("completion"))
				if failure := objectValue(row.Get("error")); failure != nil {
					outcome = failure.Without("message").Merge(j.New("error", failure.Get("message")))
				}
				cancelled, cancel := context.WithCancel(context.Background())
				cancel()
				reply = h.InvokeTool(cancelled, "user-1", "spawn_agent", nil, request.Copy().Merge(j.New("next", reply.Get("next"), "outcome", outcome)))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
				for _, key := range []string{"code", "outcomeUnknown"} {
					if reply.Has(key) {
						actual.Set(key, reply.Get(key))
					}
				}
			}
			if !j.DeepEqual(actual, row.Get("expected")) {
				t.Fatalf("Outcome got %s\nwant %s", j.Encode(actual), j.Encode(row.Get("expected")))
			}
			expected := []any{}
			contextRead := false
			for _, call := range values(row.Get("calls")) {
				entry := objectValue(call)
				if entry.Get("kind") == "completion" {
					expected = append(expected, entry.Without("kind"))
				}
				contextRead = contextRead || entry.Get("kind") == "context"
			}
			if !j.DeepEqual(calls, expected) {
				t.Fatalf("Model requests got %s\nwant %s", j.Encode(calls), j.Encode(expected))
			}
			if contextRead != (metadata.Load() > 0) {
				t.Fatalf("Metadata request order differed: %d", metadata.Load())
			}
			frame := objectValue(reply.Get("next"))
			if frame.Get("completed") == nil {
				t.Fatal("Outcome was not retained", string(j.Encode(reply)))
			}
			replacement := New(root, app, "user-1", nil)
			t.Cleanup(replacement.Close)
			replay := replacement.InvokeTool(context.Background(), "user-1", "spawn_agent", j.New("prompt", "Different input"), j.New("next", frame))
			if replay.Get("result") != reply.Get("result") || replay.Get("error") != reply.Get("error") || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("Owner replacement repeated the model or changed its outcome")
			}
		})
	}
}

func TestIsolatedResultDoesNotTrimSuccessfulModelOutput(t *testing.T) {
	result := isolatedToolResult(j.New("result", j.New("choices", []any{j.New("finish_reason", "stop", "message", j.New("content", "\uFEFF 🌿 preserved \n"))})))
	if result.Get("result") != "\uFEFF 🌿 preserved \n" {
		t.Fatal(string(j.Encode(result)))
	}
	if invalid := isolatedToolResult(j.New("result", j.New("choices", []any{j.New("finish_reason", "stop", "message", j.New("content", strings.Repeat("\uFEFF", 3)))}))); invalid.Get("error") == nil {
		t.Fatal("Empty model output became a complete response")
	}
}

func TestIsolatedPreparationRetainsKnownSettingsSourcesForOwnerReplacement(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/models" {
			fmt.Fprint(w, `[{"id":"fixture-model","context":200000}]`)
		} else {
			fmt.Fprint(w, `[]`)
		}
	}))
	defer api.Close()
	state := j.New("active", []any{})
	effect := func(_ context.Context, action, user string, input any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("Unexpected effect: %s", action)
		}
		fields := objectValue(input)
		if fields.Has("observation") {
			state.Set("observation", j.Clone(fields.Get("observation")))
		}
		if pending := fields.Get("pending"); pending != nil {
			state.Set("active", []any{j.Clone(pending)})
		}
		return j.Clone(state), nil
	}
	h := New(root, app, "user-1", effect)
	defer h.Close()
	if saved := h.setting("user-1", "save-device", j.New("llmBaseUrl", api.URL+"/v1", "llmApiKey", "controlled-fixture-key", "defaultModel", "fixture-model")); saved.Get("error") != nil {
		t.Fatal(string(j.Encode(saved)))
	}
	first := h.InvokeTool(context.Background(), "user-1", "spawn_agent", j.New("prompt", "Original request"), j.New("callId", "isolated-known-settings", "permissionScope", j.New("profile", "chat", "settings", j.New())))
	if first.Get("error") != nil || objectValue(objectValue(first.Get("next")).Get("effect")).Get("kind") != "model-completion" {
		t.Fatal(string(j.Encode(first)))
	}
	path := filepath.Join(root, "shared/settings.json")
	if err := os.Rename(path, path+"-original"); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", effect)
	defer replacement.Close()
	if err := replacement.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if lost := replacement.setting("user-1", "load", nil); lost.Get("error") == nil {
		t.Fatal("Previously known settings became new defaults after owner replacement")
	}
	if err := os.Rename(path+"-original", path); err != nil {
		t.Fatal(err)
	}
	if restored := replacement.setting("user-1", "load", nil); restored.Get("error") != nil || objectValue(restored.Get("result")).Get("defaultModel") != "fixture-model" {
		t.Fatal(string(j.Encode(restored)))
	}
}

func TestIsolatedMetadataAwaitRechecksPermissionAndRetainsThePreparedRequest(t *testing.T) {
	for _, change := range []string{"deny", "cancel", "settings-outage"} {
		t.Run(change, func(t *testing.T) {
			app, _ := filepath.Abs("../../..")
			root := t.TempDir()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var h *Handler
			ready := make(chan struct{})
			var once sync.Once
			var metadata atomic.Int32
			path := filepath.Join(root, "shared/settings.json")
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				<-ready
				metadata.Add(1)
				once.Do(func() {
					switch change {
					case "deny":
						failure := h.setting("user-1", "save-device", j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New("spawn_agent", "deny"))))))
						if failure.Get("error") != nil {
							t.Error(string(j.Encode(failure)))
						}
					case "cancel":
						cancel()
					case "settings-outage":
						if err := os.Rename(path, path+"-original"); err != nil {
							t.Error(err)
						}
					}
				})
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/api/models" {
					fmt.Fprint(w, `[{"id":"fixture-model","context":200000}]`)
				} else {
					fmt.Fprint(w, `[]`)
				}
			}))
			defer api.Close()
			h = New(root, app, "user-1", nil)
			defer h.Close()
			if saved := h.setting("user-1", "save-device", j.New("llmBaseUrl", api.URL+"/v1", "llmApiKey", "controlled-fixture-key", "defaultModel", "fixture-model")); saved.Get("error") != nil {
				close(ready)
				t.Fatal(string(j.Encode(saved)))
			}
			close(ready)
			first := h.InvokeTool(ctx, "user-1", "spawn_agent", j.New("prompt", "Original request"), j.New("callId", "isolated-live-scope", "permissionScope", j.New("profile", "chat", "settings", j.New())))
			frame := objectValue(first.Get("next"))
			if first.Get("error") == nil || frame.Get("effect") != nil {
				t.Fatalf("Started model request after %s: %s", change, j.Encode(first))
			}
			switch change {
			case "deny":
				if !strings.Contains(stringValue(first.Get("error")), "denied") || frame.Get("completed") == nil {
					t.Fatal(string(j.Encode(first)))
				}
			case "cancel":
				if first.Get("code") != "ABORT_ERR" || frame.Get("completed") == nil {
					t.Fatal(string(j.Encode(first)))
				}
			case "settings-outage":
				if first.Get("retryable") != true || frame.Get("stage") != "isolated-ready" || frame.Get("isolatedRequest") == nil {
					t.Fatal(string(j.Encode(first)))
				}
				reads := metadata.Load()
				original := j.Clone(frame.Get("isolatedRequest"))
				if err := os.Rename(path+"-original", path); err != nil {
					t.Fatal(err)
				}
				if newer := h.setting("user-1", "save-device", j.New("defaultModel", "a-new-default-model")); newer.Get("error") != nil {
					t.Fatal(string(j.Encode(newer)))
				}
				repaired := h.InvokeTool(context.Background(), "user-1", "spawn_agent", nil, j.New("next", frame))
				effect := objectValue(objectValue(repaired.Get("next")).Get("effect"))
				if repaired.Get("error") != nil || !j.DeepEqual(effect, original) || metadata.Load() != reads {
					t.Fatalf("Repair rebuilt the already prepared request: %s", j.Encode(repaired))
				}
			}
		})
	}
}
