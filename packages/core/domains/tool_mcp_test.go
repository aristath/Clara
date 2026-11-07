package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMCPInvocationMatchesActualTypeScriptCallbacksAndPublishedImages(t *testing.T) {
	data, err := os.ReadFile("testdata/mcp-application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	ids := regexp.MustCompile(`[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}`)
	for _, value := range values(decoded) {
		capture := objectValue(value)
		t.Run(stringValue(capture.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			h := New(root, app, "user-1", nil)
			t.Cleanup(h.Close)
			name, user := stringValue(capture.Get("name")), stringValue(capture.Get("user"))
			reply := h.InvokeTool(context.Background(), user, name, objectValue(capture.Get("args")), j.New("callId", "captured-mcp", "invocationId", "capture-call", "selectedMcp", capture.Get("selectedMcp")))
			calls, step := []any{}, 0
			for iteration := 0; iteration < 20; iteration++ {
				next := objectValue(reply.Get("next"))
				if next.Get("completed") != nil || next == nil {
					break
				}
				if reply.Get("error") != nil {
					t.Fatalf("Unexpected local recovery: %s", j.Encode(reply))
				}
				fields := j.New("next", next)
				if effect := objectValue(next.Get("effect")); effect != nil {
					if effect.Get("kind") == "mcp-connect" {
						fields.Set("outcome", j.New("result", capture.Get("handle")))
					} else {
						var request *j.Object
						op := "call"
						if effect.Get("kind") == "mcp-call" {
							selected := objectValue(effect.Get("selectedMcp"))
							request = j.New("generation", objectValue(selected.Get("handle")).Get("generation"), "name", selected.Get("rawToolName"), "args", effect.Get("args"), "callKey", objectValue(next.Get("context")).Get("invocationId"))
						} else if effect.Get("kind") == "mcp-search" {
							op = "search"
							request = effect.Without("kind")
						} else {
							t.Fatalf("Unexpected effect: %s", j.Encode(effect))
						}
						calls = append(calls, j.New("op", op, "fields", request))
						steps := values(capture.Get("steps"))
						if step >= len(steps) {
							t.Fatal("Repeated external action")
						}
						response := objectValue(steps[step])
						step++
						outcome := j.New("result", response.Get("value"))
						if failure := objectValue(response.Get("error")); failure != nil {
							outcome = failure.Without("message").Merge(j.New("error", failure.Get("message")))
						}
						fields.Set("outcome", outcome)
					}
				}
				reply = h.InvokeTool(context.Background(), user, name, nil, fields)
			}
			if objectValue(reply.Get("next")).Get("completed") == nil {
				t.Fatalf("Unfinished tool: %s", j.Encode(reply))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
				if reply.Has("outcomeUnknown") {
					actual.Set("outcomeUnknown", reply.Get("outcomeUnknown"))
				}
			}
			normalized, err := j.Decode([]byte(ids.ReplaceAllString(string(j.Encode(actual)), "<asset-id>")))
			if err != nil || !j.DeepEqual(normalized, capture.Get("expected")) || !j.DeepEqual(calls, capture.Get("calls")) {
				t.Fatalf("Got %s, calls %s; want %s, calls %s", j.Encode(normalized), j.Encode(calls), j.Encode(capture.Get("expected")), j.Encode(capture.Get("calls")))
			}
			assets := []any{}
			for _, value := range values(objectValue(reply.Get("result")).Get("attachments")) {
				asset, err := h.media.Run(media.Record{"op": "asset", "directory": filepath.Join(root, "users", user, "assets"), "id": objectValue(value).Get("assetId")})
				if err != nil {
					t.Fatal(err)
				}
				row := objectValue(orderedMedia(asset))
				assets = append(assets, j.New("filename", row.Get("filename"), "mimeType", row.Get("mimeType"), "sizeBytes", row.Get("sizeBytes"), "source", row.Get("source")))
			}
			if !j.DeepEqual(assets, capture.Get("assets")) {
				t.Fatalf("Published images differ: %s; want %s", j.Encode(assets), j.Encode(capture.Get("assets")))
			}
		})
	}
}

func mcpSelection(server, tool string) (string, *j.Object, *j.Object) {
	name := "mcp__" + server + "__" + tool
	schema := j.New("type", "object", "properties", j.New("n", j.New("type", "number"), "user", j.New("type", "string")))
	handle := j.New("name", server, "generation", "original-generation", "tools", []any{j.New("name", tool, "inputSchema", schema)})
	selected := j.New("serverName", server, "rawToolName", tool, "handle", handle, "definition", j.New("type", "function", "function", j.New("name", name, "parameters", schema)))
	return name, selected, handle
}

func TestMCPMediaObservationFailureKeepsAcceptedBytesForLocalRepair(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	unavailable := true
	effect := func(_ context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("Unexpected effect %s", action)
		}
		fields := objectValue(args)
		if unavailable && fields.Has("media") && fields.Get("pending") == nil {
			return nil, errors.New("Observation receiver temporarily unavailable")
		}
		return j.New("active", []any{}), nil
	}
	h := New(root, app, "user-1", effect)
	t.Cleanup(h.Close)
	name, selected, handle := mcpSelection("fixture", "observe")
	first := h.InvokeTool(context.Background(), "user-1", name, j.New(), j.New("callId", "mirror-image-mcp", "selectedMcp", selected))
	call := advanceMCP(t, h, context.Background(), name, j.New("next", first.Get("next"), "outcome", j.New("result", handle)))
	accepted := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", call.Get("next"), "outcome", j.New("result", j.New("text", "Retained image", "images", []any{"iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"}, "isError", false))))
	id := values(objectValue(accepted.Get("next")).Get("mcpImageIds"))[0]
	waiting := advanceMCP(t, h, context.Background(), name, j.New("next", accepted.Get("next")))
	frame := objectValue(waiting.Get("next"))
	if waiting.Get("retryable") != true || waiting.Get("storage") != true || frame.Get("mcpResult") == nil || frame.Get("completed") != nil || frame.Get("effect") != nil {
		t.Fatalf("Observation failure discarded the accepted result: %s", j.Encode(waiting))
	}
	h.Close()
	unavailable = false
	replacement := New(root, app, "user-1", effect)
	t.Cleanup(replacement.Close)
	done := advanceMCP(t, replacement, context.Background(), name, j.New("next", frame))
	if done.Get("error") != nil || objectValue(values(objectValue(done.Get("result")).Get("attachments"))[0]).Get("assetId") != id {
		t.Fatalf("Repair changed the accepted publication: %s", j.Encode(done))
	}
}

func advanceMCP(t *testing.T, h *Handler, ctx context.Context, name string, fields *j.Object) *j.Object {
	t.Helper()
	for range 12 {
		reply := h.InvokeTool(ctx, "user-1", name, nil, fields)
		next := objectValue(reply.Get("next"))
		if reply.Get("error") != nil || next == nil || next.Get("completed") != nil || next.Get("effect") != nil {
			return reply
		}
		fields = j.New("next", next)
	}
	t.Fatal("MCP continuation did not reach an effect or result")
	return nil
}

func TestMCPInvocationRetainsSelectedIdentityAndExactConnectionAcrossOwnerReplacement(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	name, selected, handle := mcpSelection("songya", "search")
	first := h.InvokeTool(context.Background(), "user-1", name, j.New("n", "2"), j.New("callId", "selected-mcp", "selectedMcp", selected))
	next := objectValue(first.Get("next"))
	if first.Get("error") != nil || objectValue(next.Get("effect")).Get("kind") != "mcp-connect" || objectValue(next.Get("args")).Get("n") != float64(2) {
		t.Fatal(string(j.Encode(first)))
	}
	selected.Set("rawToolName", "must-not-rebind")
	latest := handle.Copy().Merge(j.New("generation", "latest-generation"))
	connected := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", next, "outcome", j.New("result", latest)))
	if objectValue(connected.Get("next")).Get("stage") != "mcp-ready" {
		t.Fatal(string(j.Encode(connected)))
	}
	h.Close()
	replacement := New(root, app, "user-1", nil)
	t.Cleanup(replacement.Close)
	call := advanceMCP(t, replacement, context.Background(), name, j.New("next", connected.Get("next")))
	effect := objectValue(objectValue(call.Get("next")).Get("effect"))
	if effect.Get("kind") != "mcp-call" || objectValue(objectValue(effect.Get("selectedMcp")).Get("handle")).Get("generation") != "latest-generation" || objectValue(effect.Get("selectedMcp")).Get("rawToolName") != "search" || !j.DeepEqual(effect.Get("args"), j.New("n", float64(2), "user", "user-1")) {
		t.Fatal(string(j.Encode(call)))
	}
	done := advanceMCP(t, replacement, context.Background(), name, j.New("next", call.Get("next"), "outcome", j.New("result", j.New("text", "Original memory result", "images", []any{}, "isError", false))))
	if done.Get("result") != "Original memory result" || objectValue(done.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(done)))
	}
	replay := replacement.InvokeTool(context.Background(), "user-1", name, j.New("n", "new args"), j.New("next", done.Get("next")))
	if replay.Get("result") != done.Get("result") || objectValue(replay.Get("next")).Get("effect") != nil {
		t.Fatal(string(j.Encode(replay)))
	}
}

func TestSongyaClassificationUsesInvocationUserAcrossOwnerReplacement(t *testing.T) {
	for _, raw := range []string{"save_memory", "save_entity", "save_topic", "save_story"} {
		t.Run(raw, func(t *testing.T) {
			app, _ := filepath.Abs("../../..")
			root := t.TempDir()
			h := New(root, app, "user-1", nil)
			t.Cleanup(h.Close)
			name, selected, handle := mcpSelection("songya", raw)
			schema := objectValue(objectValue(selected.Get("definition")).Get("function")).Get("parameters")
			properties := objectValue(objectValue(schema).Get("properties"))
			properties.Set("type_user", j.New("type", "string"))
			properties.Set("id", j.New("type", "string"))
			first := h.InvokeTool(context.Background(), "user-1", name, j.New("n", "2", "id", "existing-record", "type_user", "another-user"), j.New("callId", "classified-mcp", "invocationId", "original-classification", "selectedMcp", selected))
			connected := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", first.Get("next"), "outcome", j.New("result", handle)))
			if connected.Get("error") != nil || objectValue(connected.Get("next")).Get("stage") != "mcp-ready" {
				t.Fatal(string(j.Encode(connected)))
			}
			h.Close()
			replacement := New(root, app, "user-1", nil)
			t.Cleanup(replacement.Close)
			call := advanceMCP(t, replacement, context.Background(), name, j.New("next", connected.Get("next")))
			next := objectValue(call.Get("next"))
			effect := objectValue(next.Get("effect"))
			args := objectValue(effect.Get("args"))
			if effect.Get("kind") != "mcp-call" || args.Get("type_user") != "user-1" || args.Get("n") != float64(2) || objectValue(next.Get("context")).Get("invocationId") != "original-classification" || objectValue(objectValue(effect.Get("selectedMcp")).Get("handle")).Get("generation") != "original-generation" {
				t.Fatalf("Classification escaped its invocation identity: %s", j.Encode(call))
			}
			if (raw == "save_memory" || raw == "save_story") && args.Has("user") {
				t.Fatal("Updating classification changed the omitted record owner", string(j.Encode(args)))
			}
			done := advanceMCP(t, replacement, context.Background(), name, j.New("next", next, "outcome", j.New("result", j.New("text", "Accepted classification", "images", []any{}, "isError", false))))
			replay := replacement.InvokeTool(context.Background(), "user-1", name, j.New("type_user", "later-user"), j.New("next", done.Get("next")))
			if replay.Get("result") != "Accepted classification" || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("Accepted classification was redispatched", string(j.Encode(replay)))
			}
		})
	}
}

func TestMCPConnectionDoesNotGrantPermissionOrEscapeCancellation(t *testing.T) {
	for _, mode := range []string{"selected", "discovered"} {
		for _, change := range []string{"deny", "cancel", "settings-outage"} {
			t.Run(mode+"-"+change, func(t *testing.T) {
				app, _ := filepath.Abs("../../..")
				root := t.TempDir()
				h := New(root, app, "user-1", nil)
				t.Cleanup(h.Close)
				name, selected, handle := mcpSelection("fixture", "read")
				if reply := h.setting("user-1", "save-device", j.New("browserSearchBaseUrl", "http://127.0.0.1:8891")); reply.Get("error") != nil {
					t.Fatal(string(j.Encode(reply)))
				}
				contextData := j.New("callId", "permission-mcp", "selectedMcp", selected, "permissionScope", j.New("profile", "chat", "settings", j.New()))
				var acquired any = handle
				if mode == "discovered" {
					contextData.Del("selectedMcp")
					acquired = j.New("handles", []any{handle})
				}
				first := h.InvokeTool(context.Background(), "user-1", name, j.New(), contextData)
				connected := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", first.Get("next"), "outcome", j.New("result", acquired)))
				ctx := context.Background()
				settings := filepath.Join(root, "shared/settings.json")
				switch change {
				case "deny":
					if reply := h.setting("user-1", "save-device", j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New(name, "deny")))))); reply.Get("error") != nil {
						t.Fatal(string(j.Encode(reply)))
					}
				case "cancel":
					cancelled, cancel := context.WithCancel(ctx)
					cancel()
					ctx = cancelled
				case "settings-outage":
					if err := os.Rename(settings, settings+"-original"); err != nil {
						t.Fatal(err)
					}
				}
				result := advanceMCP(t, h, ctx, name, j.New("next", connected.Get("next")))
				if result.Get("error") == nil || objectValue(objectValue(result.Get("next")).Get("effect")) != nil {
					t.Fatalf("Started MCP call after %s: %s", change, j.Encode(result))
				}
				if change == "settings-outage" {
					if result.Get("storage") != true || objectValue(result.Get("next")).Get("stage") != "mcp-ready" || objectValue(result.Get("next")).Get("completed") != nil {
						t.Fatal(string(j.Encode(result)))
					}
					if err := os.Rename(settings+"-original", settings); err != nil {
						t.Fatal(err)
					}
					repaired := advanceMCP(t, h, context.Background(), name, j.New("next", result.Get("next")))
					if objectValue(objectValue(repaired.Get("next")).Get("effect")).Get("kind") != "mcp-call" {
						t.Fatal(string(j.Encode(repaired)))
					}
				} else if change == "deny" && !strings.Contains(stringValue(result.Get("error")), "denied") || change == "cancel" && result.Get("code") != "ABORT_ERR" {
					t.Fatal(string(j.Encode(result)))
				}
			})
		}
	}
}

func TestMCPImagePublicationRetainsBytesAndIDsThroughReplacementStorageAndCore(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	directory := filepath.Join(root, "users/user-1/assets")
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	if _, err := h.media.Publish(directory, strings.NewReader("original"), media.Record{"id": "original", "filename": "original.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	name, selected, handle := mcpSelection("fixture", "observe")
	first := h.InvokeTool(context.Background(), "user-1", name, j.New(), j.New("callId", "image-mcp", "selectedMcp", selected))
	call := advanceMCP(t, h, context.Background(), name, j.New("next", first.Get("next"), "outcome", j.New("result", handle)))
	raw := j.New("text", "", "images", []any{"iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"}, "isError", false)
	accepted := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", call.Get("next"), "outcome", j.New("result", raw)))
	frame := objectValue(accepted.Get("next"))
	id := values(frame.Get("mcpImageIds"))[0]
	h.Close()
	if err := os.Rename(directory, directory+"-original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", nil)
	t.Cleanup(replacement.Close)
	deferred := advanceMCP(t, replacement, context.Background(), name, j.New("next", frame))
	if deferred.Get("error") == nil || objectValue(deferred.Get("next")).Get("completed") != nil || objectValue(deferred.Get("next")).Get("mcpResult") == nil {
		t.Fatalf("Lost accepted image: %s", j.Encode(deferred))
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal("Publication touched replacement storage", err)
	}
	if err := os.Rename(directory+"-original", directory); err != nil {
		t.Fatal(err)
	}
	done := advanceMCP(t, replacement, context.Background(), name, j.New("next", deferred.Get("next")))
	if done.Get("error") != nil || objectValue(done.Get("result")).Get("text") != "Image observation captured." || objectValue(values(objectValue(done.Get("result")).Get("attachments"))[0]).Get("assetId") != id {
		t.Fatal(string(j.Encode(done)))
	}
	asset, err := replacement.media.Run(media.Record{"op": "asset", "directory": directory, "id": id})
	if err != nil || objectValue(orderedMedia(asset)).Get("filename") != name+"-1.png" {
		t.Fatal("Published wrong image", asset, err)
	}
}

func TestMCPQueuedInvocationDiscoversItsExactBindingOnceAndRetainsItForRepair(t *testing.T) {
	application, _ := filepath.Abs("../../..")
	stringsData, err := os.ReadFile(filepath.Join(application, "data/llm-strings.json"))
	if err != nil {
		t.Fatal(err)
	}
	app, root := t.TempDir(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	stringsFile := filepath.Join(app, "data/llm-strings.json")
	if err := os.WriteFile(stringsFile, stringsData, 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	name := canonicalMCPToolName("a__b", "c", false)
	schema := j.New("type", "object", "properties", j.New("n", j.New("type", "number")))
	chosen := j.New("name", "a__b", "generation", "held-generation", "tools", []any{j.New("name", "c", "inputSchema", schema)})
	other := j.New("name", "a", "generation", "other-generation", "tools", []any{j.New("name", "b__c", "inputSchema", schema)})
	first := h.InvokeTool(context.Background(), "user-1", name, j.New("n", "2"), j.New("callId", "queued-exact-binding", "invocationId", "original-job-call"))
	effect := objectValue(objectValue(first.Get("next")).Get("effect"))
	if first.Get("error") != nil || effect.Get("kind") != "mcp-connect" || effect.Has("selectedMcp") {
		t.Fatal(string(j.Encode(first)))
	}
	acquired := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", first.Get("next"), "outcome", j.New("result", j.New("handles", []any{other, chosen}))))
	frame := objectValue(acquired.Get("next"))
	if frame.Get("stage") != "mcp-ready" || len(values(frame.Get("mcpHandles"))) != 2 || frame.Get("effect") != nil {
		t.Fatal(string(j.Encode(acquired)))
	}
	if err := os.Rename(stringsFile, stringsFile+"-original"); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", nil)
	t.Cleanup(replacement.Close)
	waiting := advanceMCP(t, replacement, context.Background(), name, j.New("next", frame))
	if waiting.Get("retryable") != true || objectValue(waiting.Get("next")).Get("stage") != "mcp-ready" || objectValue(waiting.Get("next")).Get("effect") != nil {
		t.Fatalf("Lost leased discovery during source repair: %s", j.Encode(waiting))
	}
	if err := os.Rename(stringsFile+"-original", stringsFile); err != nil {
		t.Fatal(err)
	}
	call := advanceMCP(t, replacement, context.Background(), name, j.New("next", waiting.Get("next")))
	selected := objectValue(objectValue(objectValue(call.Get("next")).Get("effect")).Get("selectedMcp"))
	if selected.Get("serverName") != "a__b" || selected.Get("rawToolName") != "c" || objectValue(selected.Get("handle")).Get("generation") != "held-generation" || objectValue(objectValue(call.Get("next")).Get("args")).Get("n") != float64(2) {
		t.Fatalf("Discovered job changed binding or arguments: %s", j.Encode(call))
	}
	done := advanceMCP(t, replacement, context.Background(), name, j.New("next", call.Get("next"), "outcome", j.New("result", j.New("text", "Original queued result", "isError", false, "images", []any{}))))
	if done.Get("result") != "Original queued result" {
		t.Fatal(string(j.Encode(done)))
	}
	unknown := h.InvokeTool(context.Background(), "user-1", "mcp__missing__read", j.New(), j.New("callId", "unknown-binding"))
	unavailable := advanceMCP(t, h, context.Background(), "mcp__missing__read", j.New("next", unknown.Get("next"), "outcome", j.New("result", j.New("handles", []any{other, chosen}))))
	if unavailable.Get("error") != "MCP tool mcp__missing__read is unavailable" || objectValue(unavailable.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(unavailable)))
	}
}
