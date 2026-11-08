package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeChatToolContinuationReusesAcceptedJobWithoutRepeatingItsAction(t *testing.T) {
	h, fields := recallFixture(t)
	h.appRoot = contextApp(t)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "session-update", "now", float64(3000), "changes", j.New("advanced_tools_enabled", true)))); err != nil {
		t.Fatal(err)
	}
	physical := 0
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" {
			return j.New(), nil
		}
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		physical++
		return nil, errors.New("continuation must not repeat an external action")
	}
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "accepted-tool-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(h.root, "accepted.txt")
	args := j.New("path", path, "content", "Do not write this again")
	owner := j.New("userId", "user-1", "sessionId", fields.Get("sessionId"), "runId", "original", "workspace", h.root)
	job, err := profile.Enqueue(j.New("name", "write_file", "args", args, "callId", "original-call", "owner", owner, "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := x.jobCall("user-1", "claim", job.Get("id")); err != nil {
		t.Fatal(err)
	}
	if _, err := x.jobCall("user-1", "complete", job.Get("id"), j.New("ok", true, "text", "Accepted once")); err != nil {
		t.Fatal(err)
	}
	settings := j.New("mcpServers", []any{})
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "continuation", settings: settings, scope: j.New("profile", "chat", "settings", settings, "sessionId", "chat"), toolContext: j.New("agentRunner", true, "sessionId", "chat")}
	parts, events := []any{}, []string{}
	messages, err := e.executeCalls(j.New("id", "continuation", "sessionId", "chat", "assistantMessageId", float64(3)),
		[]any{j.New("id", "new-call", "function", j.New("name", "write_file", "arguments", string(j.Encode(args))))}, float64(1), h.root, []any{job.Get("id")}, 12000, j.New(),
		func(items []any) (bool, error) { parts = append(parts, items...); return true, nil },
		func(name string, _ *j.Object) error { events = append(events, name); return nil })
	if err != nil || physical != 0 || len(messages) != 1 || len(parts) != 2 || !strings.Contains(stringValue(objectValue(messages[0]).Get("content")), "Accepted once") || objectValue(parts[1]).Get("result") != "Accepted once" {
		t.Fatalf("messages=%s parts=%s effects=%d error=%v", j.Encode(messages), j.Encode(parts), physical, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("accepted write was executed again", err)
	}
	if strings.Join(events, ",") != "tool.call.started,tool.call.finished" {
		t.Fatal(events)
	}
	for _, recovery := range [][]any{{"missing-accepted-job"}, {job.Get("id")}} {
		other := owner.Copy().Merge(j.New("runId", "another", "sessionId", "different-chat"))
		_, err := e.dispatch("write_file", args, "another-call", other, recovery, 12000)
		if err == nil || physical != 0 {
			t.Fatal("unavailable/foreign recovery admitted a fresh action", err, physical)
		}
	}
}

func TestNativeChatImmediateToolsKeepTheirReceiptAcrossRetryAndProviderReplacement(t *testing.T) {
	for _, mode := range []string{"provider-replacement", "returned-publication"} {
		t.Run(mode, func(t *testing.T) {
			h, fields := recallFixture(t)
			h.appRoot = contextApp(t)
			var mu sync.Mutex
			pending := map[string]*j.Object{}
			provider, edited := "original-provider", false
			h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
				q := objectValue(args)
				mu.Lock()
				defer mu.Unlock()
				switch action {
				case "jobProvider":
					return j.New("host", provider, "calls", []any{}), nil
				case "contextProvider":
					return j.New("handles", []any{}, "states", []any{}), nil
				case "conversationContext":
					return j.New("directory", fields.Get("directory"), "notify", false, "executionHost", provider), nil
				case "domainObservations":
					if value := objectValue(q.Get("pending")); value != nil {
						pending[stringValue(value.Get("callId"))] = objectValue(j.Clone(value))
						if value.Has("completed") && mode == "returned-publication" && !edited {
							edited = true
							if _, err := h.conversationState("working-memory", fields.Copy().Merge(j.New("command", "write", "content", "Newer user note"))); err != nil {
								t.Error(err)
							}
							return nil, errors.New("returned receipt acknowledgement was lost")
						}
					}
					delete(pending, stringValue(q.Get("settled")))
					active := []any{}
					for _, value := range pending {
						active = append(active, j.Clone(value))
					}
					return j.New("active", active), nil
				}
				return j.New(), nil
			}
			old, err := h.executionOwner(context.Background(), j.New("executionHost", provider))
			if err != nil {
				t.Fatal(err)
			}
			if mode == "provider-replacement" {
				mu.Lock()
				provider = "replacement-provider"
				mu.Unlock()
				current, err := h.executionOwner(context.Background(), j.New("executionHost", "replacement-provider"))
				if err != nil || current == old || old.host.ObservationContext().Err() == nil {
					t.Fatal("fixture did not replace the actual execution host", err)
				}
			}
			settings := j.New("mcpServers", []any{})
			e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "chat-tools", settings: settings,
				scope: j.New("profile", "chat", "sessionId", "chat", "settings", settings), toolContext: j.New("sessionId", "chat", "agentRunner", true)}
			owner := j.New("runId", "chat-run", "sessionId", "chat", "workspace", h.root)
			result, err := e.dispatch("conversation_memory_write", j.New("content", "Original accepted note"), "save-note", owner, nil, 12000)
			if err != nil || objectValue(result).Get("ok") != true {
				t.Fatal("native chat lost its direct invocation", string(j.Encode(result)), err)
			}
			if err := e.acknowledge("conversation_memory_write", "save-note", owner); err != nil {
				t.Fatal(err)
			}
			text, err := h.conversationState("working-memory", fields.Copy().Merge(j.New("command", "read")))
			want := "Original accepted note"
			if mode == "returned-publication" {
				want = "Newer user note"
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil || text != want || len(pending) != 0 || mode == "returned-publication" && !edited {
				t.Fatal("repair repeated the write or failed to acknowledge its retained receipt", text, err, len(pending), edited)
			}
		})
	}
}

func TestNativeChatToolArgumentFailureRetainsCallAndUsefulDiagnostic(t *testing.T) {
	for _, raw := range []string{"null", "[]", `"command"`, "42", "true", `{"command":"printf interrupted`} {
		t.Run(raw, func(t *testing.T) {
			h := settingsApplication(t, nil)
			e := &chatExposure{h: h, ctx: context.Background(), user: "user-1"}
			call := j.New("id", "call", "function", j.New("name", "write_file", "arguments", raw))
			before := string(j.Encode(call))
			parts := []any{}
			messages, err := e.executeCalls(j.New("id", "run"), []any{call}, float64(1), h.root, nil, 12000, nil,
				func(items []any) (bool, error) { parts = append(parts, items...); return true, nil },
				func(string, *j.Object) error { return nil })
			if err != nil || len(parts) != 2 || objectValue(parts[0]).Get("args") != raw || objectValue(parts[1]).Get("isError") != true || len(messages) != 1 || !strings.HasPrefix(stringValue(objectValue(messages[0]).Get("content")), "Error: ") || before != string(j.Encode(call)) {
				t.Fatal("invalid arguments changed the call or lost its diagnostic", string(j.Encode(parts)), string(j.Encode(messages)), err)
			}
			jobs, err := h.jobCall("user-1", "list")
			if err != nil || len(values(jobs)) != 0 {
				t.Fatal("invalid arguments admitted an operational action", jobs, err)
			}
		})
	}
}

func TestNativeChatToolProjectionPreservesAcceptedOutputChronologyAndReadBudget(t *testing.T) {
	h, fields := recallFixture(t)
	h.appRoot = contextApp(t)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "session-update", "now", float64(3000), "changes", j.New("advanced_tools_enabled", true)))); err != nil {
		t.Fatal(err)
	}
	observations := nativeTestObservations()
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "jobProvider" {
			return j.New("host", "accepted-output", "calls", []any{}), nil
		}
		if action == "contextProvider" {
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		if action == "domainObservations" {
			return observations(args), nil
		}
		return nil, errors.New("saved output must not execute an external effect")
	}
	args := j.New("path", filepath.Join(h.root, "never-write.txt"), "content", "Already accepted")
	owner := j.New("userId", "user-1", "sessionId", "chat", "runId", "original", "workspace", h.root)
	value, err := h.jobCall("user-1", "create", j.New("name", "write_file", "args", args, "callId", "original-write", "owner", owner, "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	job := objectValue(value)
	large := strings.Repeat("x", 70000)
	if _, err := h.jobCall("user-1", "finish", job.Get("id"), "succeeded", j.New("ok", true, "text", large)); err != nil {
		t.Fatal(err)
	}
	settings := j.New("mcpServers", []any{})
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "output-projection", settings: settings,
		scope: j.New("profile", "chat", "settings", settings, "sessionId", "chat"), toolContext: j.New("sessionId", "chat", "agentRunner", true)}
	id := "job:" + stringValue(job.Get("id")) + ":result"
	calls := []any{
		j.New("id", "saved-write", "function", j.New("name", "write_file", "arguments", string(j.Encode(args)))),
		j.New("id", "read-page", "function", j.New("name", "read_tool_result", "arguments", string(j.Encode(j.New("result_id", id, "max_chars", float64(16000)))))),
	}
	parts := []any{}
	messages, err := e.executeCalls(j.New("id", "continuation", "sessionId", "chat", "assistantMessageId", float64(3)), calls, float64(1), h.root, []any{job.Get("id")}, 7812, j.New(),
		func(items []any) (bool, error) { parts = append(parts, items...); return true, nil },
		func(string, *j.Object) error { return nil })
	if err != nil || len(parts) != 4 || len(messages) != 2 {
		t.Fatal("saved output failed native projection", err, len(parts), string(j.Encode(messages)))
	}
	for index, kind := range []string{"tool_call", "tool_result", "tool_call", "tool_result"} {
		if objectValue(parts[index]).Get("type") != kind || objectValue(parts[index]).Get("id") != []string{"saved-write", "saved-write", "read-page", "read-page"}[index] {
			t.Fatal("tool chronology changed", string(j.Encode(parts)))
		}
	}
	projected := stringValue(objectValue(messages[0]).Get("content"))
	page := stringValue(objectValue(parts[3]).Get("result"))
	_, reference, referenced := strings.Cut(projected, `read_tool_result(result_id="`)
	storedID, _, closed := strings.Cut(reference, `"`)
	if objectValue(parts[1]).Get("result") != large || !referenced || !closed || len(projected) > 7812 || strings.Contains(projected, large) {
		t.Fatal("full result archive or bounded retrieval reference changed", len(projected), string(j.Encode(messages[0])))
	}
	recovered, offset := "", float64(0)
	for {
		value, err := e.toolResults("read", j.New("id", storedID, "sessionId", "chat", "offset", offset, "maximum", float64(16000), "budget", float64(7812)))
		if err != nil {
			t.Fatal("accepted output could not be read", err, storedID)
		}
		recovered += stringValue(objectValue(value).Get("text"))
		next := objectValue(objectValue(value).Get("data")).Get("nextOffset")
		if next == nil {
			break
		}
		if contextNumber(next) <= offset {
			t.Fatal("accepted output pagination made no progress", value)
		}
		offset = contextNumber(next)
	}
	if recovered != large {
		t.Fatal("bounded reference did not preserve the complete accepted output", len(recovered), storedID)
	}
	if len(page) > 7812 || len(page) < 6000 || !strings.Contains(page, `"endOffset":6788`) || objectValue(parts[3]).Get("isError") == true {
		t.Fatal("immediate reader did not receive the active output budget", len(page))
	}
	if _, err := os.Stat(stringValue(args.Get("path"))); !os.IsNotExist(err) {
		t.Fatal("projection repeated the accepted write", err)
	}
}

func TestNativeChatMemoryCallKeepsLiteralTextThroughArgumentExpansionAndRecovery(t *testing.T) {
	h, _ := recallFixture(t)
	h.appRoot = contextApp(t)
	physical := 0
	observations := nativeTestObservations()
	handle := j.New("name", "songya", "tools", []any{j.New("name", "save_memory", "inputSchema", j.New("type", "object", "properties", j.New("text", j.New("type", "string"), "entities", j.New("type", "array", "items", j.New("type", "string")))))})
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" {
			return j.New("handles", []any{handle}, "states", []any{j.New("name", "songya", "status", "available")}), nil
		}
		if action == "domainObservations" {
			return observations(args), nil
		}
		physical++
		return nil, errors.New("literal recovery must not admit another memory write")
	}
	args := j.New("text", "I wrote ~/notes, @/memories and PLAYBOOK_CWD in my notebook.", "entities", []any{"Notebook"})
	value, err := h.jobCall("user-1", "create", j.New("name", "mcp__songya__save_memory", "args", args, "callId", "memory-save", "owner", j.New("userId", "user-1", "sessionId", "chat", "runId", "original", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	job := objectValue(value)
	if _, err := h.jobCall("user-1", "finish", job.Get("id"), "succeeded", j.New("ok", true, "text", "Saved once")); err != nil {
		t.Fatal(err)
	}
	settings := j.New("mcpServers", []any{j.New("name", "songya", "command", "fixture")})
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "literal-memory", settings: settings,
		scope: j.New("profile", "chat", "settings", settings, "sessionId", "chat"), toolContext: j.New("sessionId", "chat", "agentRunner", true)}
	var started *j.Object
	messages, err := e.executeCalls(j.New("id", "continuation", "sessionId", "chat", "assistantMessageId", float64(3)),
		[]any{j.New("id", "memory-recovery", "function", j.New("name", "mcp__songya__save_memory", "arguments", string(j.Encode(args))))}, float64(1), h.root, []any{job.Get("id")}, 12000, j.New(),
		func([]any) (bool, error) { return true, nil }, func(name string, fields *j.Object) error {
			if name == "tool.call.started" {
				started = fields
			}
			return nil
		})
	if err != nil || physical != 0 || len(messages) != 1 || objectValue(messages[0]).Get("content") != "Saved once" || !j.DeepEqual(started.Get("arguments"), args) {
		t.Fatal("literal memory text changed or accepted save was repeated", err, physical, started, string(j.Encode(messages)))
	}
}

func TestNativeChatAcceptedMediaReachesOrderedPartsAndTheNextModelInput(t *testing.T) {
	h, _ := recallFixture(t)
	h.appRoot = contextApp(t)
	observations := nativeTestObservations()
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" {
			return observations(args), nil
		}
		if action == "contextProvider" {
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		return nil, errors.New("accepted media must not be generated again")
	}
	picture, err := os.ReadFile("../../media/testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	for _, asset := range []struct {
		id, filename, mime string
		data               []byte
	}{{"image", "image.png", "image/png", picture}, {"video", "video.mp4", "video/mp4", []byte("frames")}, {"speech", "speech.wav", "audio/wav", []byte("speech")}} {
		if _, err := h.media.Publish(filepath.Join(h.root, "users/user-1/assets"), bytes.NewReader(asset.data), media.Record{"id": asset.id, "filename": asset.filename, "mimeType": asset.mime, "buffer": true}, 1000); err != nil {
			t.Fatal(err)
		}
	}
	value, err := h.jobCall("user-1", "create", j.New("name", "generate_image", "args", j.New(), "callId", "original-media", "owner", j.New("userId", "user-1", "sessionId", "chat", "runId", "original", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	job := objectValue(value)
	if _, err := h.jobCall("user-1", "finish", job.Get("id"), "succeeded", j.New("ok", true, "text", "Generated.", "attachments", []any{
		j.New("assetId", "image", "alt", "A picture", "filename", "message-name.png"), j.New("assetId", "image"),
		j.New("assetId", "video", "alt", "Video"), j.New("assetId", "speech", "transcript", "Accepted speech", "speech", true),
	})); err != nil {
		t.Fatal(err)
	}
	settings := j.New("mcpServers", []any{})
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "media-recovery", settings: settings,
		scope: j.New("profile", "chat", "settings", settings, "sessionId", "chat"), toolContext: j.New("sessionId", "chat", "agentRunner", true)}
	parts := []any{}
	messages, err := e.executeCalls(j.New("id", "continuation", "sessionId", "chat", "assistantMessageId", float64(3)), []any{j.New("id", "recover-media", "function", j.New("name", "generate_image", "arguments", "{}"))}, float64(1), h.root, []any{job.Get("id")}, 12000, j.New(),
		func(items []any) (bool, error) { parts = append(parts, items...); return true, nil }, func(string, *j.Object) error { return nil })
	if err != nil || len(parts) != 5 || len(messages) != 3 {
		t.Fatal("accepted media was lost, duplicated or regenerated", err, string(j.Encode(parts)), string(j.Encode(messages)))
	}
	for index, kind := range []string{"tool_call", "tool_result", "image", "video", "audio"} {
		if objectValue(parts[index]).Get("type") != kind {
			t.Fatal("media and tool chronology changed", string(j.Encode(parts)))
		}
	}
	wire := string(j.Encode(messages[1:]))
	if objectValue(parts[2]).Get("filename") != "message-name.png" || objectValue(parts[4]).Get("transcript") != "Accepted speech" || !strings.Contains(wire, "data:image/png;base64,"+base64.StdEncoding.EncodeToString(picture)) || !strings.Contains(wire, "data:video/mp4;base64,"+base64.StdEncoding.EncodeToString([]byte("frames"))) || strings.Contains(wire, "input_audio") {
		t.Fatal("next model input lost native media or changed speech handling", string(j.Encode(parts)), wire)
	}
}

func TestNativeChatImmediateOutcomeIsAcknowledgedOnlyAfterExplicitPublication(t *testing.T) {
	for _, published := range []bool{false, true} {
		t.Run(map[bool]string{false: "unpublished", true: "published"}[published], func(t *testing.T) {
			h, _ := recallFixture(t)
			h.appRoot = contextApp(t)
			observations := nativeTestObservations()
			h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
				if action == "domainObservations" {
					return observations(args), nil
				}
				if action == "jobProvider" {
					return j.New("host", "publication", "calls", []any{}), nil
				}
				return j.New("handles", []any{}, "states", []any{}), nil
			}
			settings := j.New("mcpServers", []any{})
			e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "publication", settings: settings,
				scope: j.New("profile", "chat", "settings", settings, "sessionId", "chat"), toolContext: j.New("sessionId", "chat", "agentRunner", true)}
			captured := false
			_, err := e.executeCalls(j.New("id", "publication-run", "sessionId", "chat", "assistantMessageId", float64(3)), []any{j.New("id", "save-note", "function", j.New("name", "conversation_memory_write", "arguments", `{"content":"Accepted once"}`))}, float64(1), h.root, nil, 12000, j.New(),
				func(parts []any) (bool, error) {
					if objectValue(parts[0]).Get("type") == "tool_result" {
						captured = true
						return published, nil
					}
					return true, nil
				}, func(string, *j.Object) error { return nil })
			pending := values(observations(nil).Get("active"))
			if err != nil || !captured || published && len(pending) != 0 || !published && (len(pending) != 1 || !objectValue(pending[0]).Has("completed")) {
				t.Fatal("immediate outcome retired before explicit publication or failed to retire afterward", err, captured, string(j.Encode(pending)))
			}
		})
	}
}
