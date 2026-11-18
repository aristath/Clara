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

func TestIsolatedResultDoesNotTrimSuccessfulModelOutput(t *testing.T) {
	result := isolatedToolResult(j.New("result", j.New("choices", []any{j.New("finish_reason", "stop", "message", j.New("content", "\uFEFF 🌿 preserved \n"))})))
	if result.Get("result") != "\uFEFF 🌿 preserved \n" {
		t.Fatal(string(j.Encode(result)))
	}
	if invalid := isolatedToolResult(j.New("result", j.New("choices", []any{j.New("finish_reason", "stop", "message", j.New("content", strings.Repeat("\uFEFF", 3)))}))); invalid.Get("error") == nil {
		t.Fatal("Empty model output became a complete response")
	}
	for _, reason := range []string{"length", "tool_calls", "content_filter", ""} {
		if reply := isolatedToolResult(j.New("result", j.New("choices", []any{j.New("finish_reason", reason, "message", j.New("content", "Useful incomplete output"))}))); reply.Get("error") == nil || reply.Get("result") != nil {
			t.Fatal("Incomplete isolated output became a completed result", reason, string(j.Encode(reply)))
		}
	}
}

func TestIsolatedRequestKeepsOnlyNamedInstructionsAndFullLiteralPrompt(t *testing.T) {
	for _, named := range []bool{false, true} {
		t.Run(fmt.Sprint(named), func(t *testing.T) {
			h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
				t.Error("preparation must not start inference")
			})
			configured := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
			if reply := h.setting("user-1", "save-device", configured.Copy().Merge(j.New("contextSize", 4096, "reasoningLevels", []any{"quick", "deep"}, "defaultReasoningEffort", "deep"))); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			if err := os.MkdirAll(filepath.Join(h.root, "agents"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(h.root, "agents/isolated-fixture.md"), []byte("---\nname: Isolated fixture\n---\nONLY_NAMED_INSTRUCTIONS"), 0600); err != nil {
				t.Fatal(err)
			}
			prompt := "Source {{item}} " + strings.Repeat("original words ", 4000)
			args := j.New("prompt", prompt, "system_prompt", "MUST_NOT_APPEAR")
			messages := []any{}
			if named {
				args.Set("agent", "isolated-fixture")
				messages = append(messages, j.New("role", "system", "content", "ONLY_NAMED_INSTRUCTIONS"))
			}
			messages = append(messages, j.New("role", "user", "content", prompt))
			reply := h.InvokeTool(t.Context(), "user-1", "spawn_agent", args, j.New("callId", "isolated-literal", "permissionScope", j.New("profile", "chat", "settings", j.New())))
			effect := objectValue(objectValue(reply.Get("next")).Get("effect"))
			params := objectValue(effect.Get("params"))
			if reply.Has("error") || effect.Get("kind") != "model-completion" || params.Get("model") != "queue-model" || !j.DeepEqual(params.Get("messages"), messages) || params.Get("tools") != nil || params.Get("chat_template_overrides") != nil || params.Get("stream") != false || params.Get("max_tokens") != float64(32768) || params.Get("reasoning_effort") != "quick" {
				t.Fatal("isolated preparation added context or changed literal input/defaults", string(j.Encode(reply)))
			}
			if h.execution != nil {
				t.Fatal("isolated preparation created an execution owner")
			}
		})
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
