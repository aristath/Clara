package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeChatPreparationUsesCanonicalHistorySelectedModelAndSharedPool(t *testing.T) {
	h := settingsApplication(t, nil)
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Example", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"First source", "Second source"} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", text, "requestId", text))); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte(fixtureContextTemplate(t, "Stable instructions ")), 0600); err != nil {
		t.Fatal(err)
	}
	model := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/models" {
			jsonResponse(w, 200, []any{j.New("id", "chosen-chat", "context", float64(200000)), j.New("id", "new-chat", "context", float64(240000))})
		} else {
			jsonResponse(w, 200, []any{})
		}
	})))
	defer model.Close()
	operations := []string{}
	h.effect = func(_ context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			if user != "user-1" || objectValue(q.Get("fields")).Get("id") != "selected-lease" {
				t.Error(user, args)
			}
			operation := stringValue(q.Get("operation"))
			operations = append(operations, operation)
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		if action == "contextProvider" {
			return nil, errors.New("unexpected context provider")
		}
		return nil, nil
	}
	for _, selected := range []string{"chosen-chat", "new-chat"} {
		configured := j.New("llmBaseUrl", model.URL+"/v1", "defaultModel", selected, "contextSize", float64(200000), "mcpServers", []any{}, "memoryContext", j.New("enabled", false))
		if reply := h.setting("user-1", "save-device", configured); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
		c, err := h.prepareChatContext(context.Background(), "user-1", j.New("sessionId", "chat", "temperature", "0.7", "messages", []any{j.New("role", "user", "content", "Spoofed supplied history")}), "selected-lease")
		if err != nil {
			t.Fatal(err)
		}
		if c.settings.Get("defaultModel") != selected || objectValue(c.route.Get("client")).Get("priority") != "interactive" || c.temperature != 0.7 || contextNumber(c.modelWindow) < 200000 {
			t.Fatal(c.settings, c.route, c.modelWindow, c.temperature)
		}
		wire := string(j.Encode(c.assembled))
		if !strings.Contains(wire, "First source") || !strings.Contains(wire, "Second source") || strings.Contains(wire, "Spoofed supplied history") || !j.DeepEqual(c.assembled.Get("requestMessageIds"), []any{float64(2)}) {
			t.Fatal(wire)
		}
		if c.directory != fields.Get("directory") || c.exposure.toolContext.Get("agentRunner") != true {
			t.Fatal(c.directory, c.exposure.toolContext)
		}
		state := newChatMessages(c)
		if len(state.active) != 1 || objectValue(state.active[0]).Get("content") != "Second source" {
			t.Fatal("runtime observations became user instructions", j.Encode(state.active))
		}
		before, err := os.ReadFile(filepath.Join(c.directory, "chat.md"))
		if err != nil {
			t.Fatal(err)
		}
		selected, err := state.prepare(200000, nil, false)
		if err != nil || !strings.Contains(string(j.Encode(selected.Get("messages"))), "Second source") || strings.Contains(string(j.Encode(selected.Get("messages"))), "messageId") {
			t.Fatal("context selection lost source data or leaked internal reference fields", j.Encode(selected), err)
		}
		after, err := os.ReadFile(filepath.Join(c.directory, "chat.md"))
		if err != nil || string(before) != string(after) {
			t.Fatal("request-only context rewrote the canonical transcript", err)
		}
		if err := c.exposure.close(); err != nil {
			t.Fatal(err)
		}
	}
	if operations[0] != "acquire" || operations[len(operations)-1] != "release" || len(slices.DeleteFunc(append([]string{}, operations...), func(op string) bool { return op != "release" })) != 2 {
		t.Fatal(operations)
	}
}

func TestNativeChatDiscoveryUsesOnlySelectedSourcesAndPreservesSchemas(t *testing.T) {
	var mu sync.Mutex
	handles, ensured := []any{}, []string{}
	h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action != "contextProvider" || q.Get("provider") != "mcp-pool" {
			return nil, errors.New("unexpected callback")
		}
		mu.Lock()
		defer mu.Unlock()
		fields := objectValue(q.Get("fields"))
		if q.Get("operation") == "ensure" {
			if fields.Get("timeoutMs") != float64(1000) {
				t.Error("changed discovery connection deadline", fields)
			}
			name := stringValue(fields.Get("name"))
			ensured = append(ensured, name)
			tools := []any{j.New("name", "web_search", "description", "Search the web", "inputSchema", j.New("type", "object", "properties", j.New("query", j.New("type", "string"))))}
			handles = append(handles, j.New("name", name, "tools", tools))
		}
		states := []any{}
		for _, handle := range handles {
			states = append(states, j.New("name", objectValue(handle).Get("name"), "status", "available"))
		}
		return j.Clone(j.New("handles", handles, "states", states)), nil
	})
	settings := j.New("mcpServers", []any{j.New("name", "searxng", "command", "search"), j.New("name", "firefox", "command", "browser"), j.New("name", "sentinel", "command", "investments")})
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "discovery", settings: settings, scope: j.New("profile", "chat", "settings", settings), toolContext: j.New("agentRunner", true)}
	value, err := e.dispatch("tools_list", j.New("group", "web"), "discovery", j.New(), nil, 12000)
	if err != nil {
		t.Fatal(err)
	}
	listed, err := j.Decode([]byte(stringValue(value)))
	if err != nil || objectValue(listed).Get("status") != "listed" || objectValue(listed).Get("complete") != true || len(ensured) != 2 || !slices.Contains(ensured, "searxng") || !slices.Contains(ensured, "firefox") {
		t.Fatal(listed, ensured, err)
	}
	definitions, err := e.definitions("visible")
	if err != nil || !strings.Contains(string(j.Encode(definitions)), "mcp__searxng__web_search") || strings.Contains(string(j.Encode(definitions)), "event_query") {
		t.Fatal(definitions, err)
	}
	before := j.Clone(definitions)
	for _, args := range []*j.Object{j.New(), j.New("group", "unknown group")} {
		if _, err := e.discover(args); err != nil {
			t.Fatal(err)
		}
		current, err := e.definitions("visible")
		if err != nil || !j.DeepEqual(current, before) || len(ensured) != 2 {
			t.Fatal("listing changed usable schemas or connected another source", current, err, ensured)
		}
	}
}

func TestChatSlashSkillGrammar(t *testing.T) {
	for _, test := range []struct{ text, want string }{
		{"/critic new request", "critic"}, {"normal follow-up", ""}, {"/clear", ""}, {"/foo.bar normal text", ""},
		{"/HELP explain", ""}, {"/critic", ""}, {"\uFEFF/RESEARCH\u00A0''", "research"}, {"/research \"quoted \\\"input\"", "research"},
	} {
		messages := []any{j.New("role", "user", "content", "/research old request"), j.New("role", "assistant", "content", "done"), j.New("role", "user", "content", test.text)}
		if got := chatSlashSkill(messages); got != test.want {
			t.Errorf("%q: got %q, want %q", test.text, got, test.want)
		}
	}
}

func TestNativeChatPreparationReconstructsWorkerAgentSkillAndReasoning(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
		t.Error("context preparation must not invoke completion")
	})
	for path, text := range map[string]string{
		"CONTEXT.md":             "{{AGENT_INSTRUCTIONS}} {{ADDITIONAL_INSTRUCTIONS}} {{SKILL}}{{CHAT_MESSAGES}}",
		"agents/researcher.md":   "---\nname: Researcher\ntemperature: 0.4\n---\nAGENT_MARKER",
		"skills/chosen/SKILL.md": "---\nname: Chosen\n---\nSELECTED_SKILL_MARKER",
	} {
		path = filepath.Join(h.root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "worker", "userId", "user-1", "name", "Worker", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(chat.Get("metadata")).Set("meta", j.New("system", j.New("kind", "worker", "iteration", float64(2), "jobId", "parent-job", "ownerUserId", "user-1", "agent", "researcher", "systemPrompt", "WORKER_MARKER", "profile", "chat"), "reasoning_effort", "medium"))
	if reply := h.conversations.Call(j.New("op", "write", "directory", fields.Get("directory"), "chat", chat), nil); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
	settings.Merge(j.New("reasoningLevels", []any{"low", "medium", "high"}, "defaultReasoningEffort", "high"))
	for _, mode := range []string{"inherited", "request-temperature", "changed-levels"} {
		if mode == "changed-levels" {
			settings.Merge(j.New("reasoningLevels", []any{"quick", "deep"}, "defaultReasoningEffort", "deep"))
		}
		if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
			t.Fatal(string(j.Encode(reply)))
		}
		body := j.New("sessionId", "worker", "messages", []any{}, "skillId", "chosen")
		if mode == "request-temperature" {
			body.Set("temperature", "0.7")
		}
		c, err := h.prepareChatContext(context.Background(), "user-1", body, "worker-"+mode)
		if err != nil {
			t.Fatal(mode, err)
		}
		wire := string(j.Encode(c.assembled.Get("systemMessages")))
		wantEffort, wantTemperature := "medium", 0.4
		if mode == "changed-levels" {
			wantEffort = "quick"
		}
		if mode == "request-temperature" {
			wantTemperature = 0.7
		}
		if c.agentID != "researcher" || c.temperature != wantTemperature || c.route.Get("effectiveReasoningEffort") != wantEffort || c.exposure.scope.Get("profile") != "chat" || c.exposure.toolContext.Get("parentJobId") != "parent-job" || c.exposure.toolContext.Get("parentIteration") != float64(2) || c.exposure.toolContext.Get("agentRunner") != true {
			t.Fatal("worker continuation lost its native routing/context", mode, c.agentID, c.temperature, c.route, c.exposure.toolContext)
		}
		for _, marker := range []string{"AGENT_MARKER", "WORKER_MARKER", "SELECTED_SKILL_MARKER"} {
			if !strings.Contains(wire, marker) {
				t.Fatal("worker continuation lost selected instructions", mode, marker, wire)
			}
		}
		if err := c.exposure.close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNativeChatLeaseCleanupSurvivesChatCancellationButStopsWithItsOwner(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	h := settingsApplication(t, func(ctx context.Context, action, _ string, args any) (any, error) {
		if action != "contextProvider" || objectValue(args).Get("operation") != "release" {
			return nil, errors.New("unexpected cleanup callback")
		}
		close(entered)
		select {
		case <-ctx.Done():
			return nil, context.Cause(ctx)
		case <-release:
			return nil, errors.New("test released the unavailable pool")
		}
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	e := &chatExposure{h: h, ctx: ctx, user: "user-1", lease: "cleanup"}
	finished := make(chan error, 1)
	go func() { finished <- e.close() }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("chat cancellation discarded pending lease cleanup")
	}
	select {
	case err := <-finished:
		t.Fatal("chat cancellation ended cleanup before owner shutdown", err)
	default:
	}
	h.Close()
	select {
	case err := <-finished:
		if !errors.Is(err, context.Canceled) {
			t.Fatal("owner shutdown did not cancel its cleanup observation", err)
		}
	case <-time.After(time.Second):
		t.Fatal("unavailable MCP cleanup outlived its actual owner")
	}
}

func TestNativeChatContinuationBudgetsRefreshedNoteBeforeRecallingSelectedSources(t *testing.T) {
	var mu sync.Mutex
	queries := [][]any{}
	recall := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		request, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		mu.Lock()
		queries = append(queries, append([]any{}, values(request.Get("messages"))...))
		mu.Unlock()
		results := []any{}
		for range values(request.Get("messages")) {
			results = append(results, j.New("mode", "semantic", "status", "ready", "incomplete", false, "items", []any{}))
		}
		jsonResponse(w, 200, j.New("results", results))
	})))
	defer recall.Close()
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
		t.Error("context selection must not invoke completion")
	})
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte(fixtureContextTemplate(t, "Stable instructions ")), 0600); err != nil {
		t.Fatal(err)
	}
	settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
	settings.Merge(j.New("contextSize", float64(6000), "recentHistoryPercent", float64(100), "songyaBaseUrl", recall.URL, "memoryContext", j.New("enabled", true),
		"toolPermissions", j.New("profiles", j.New("chat", j.New("default", "deny", "tools", j.New("conversation_memory_read", "allow", "conversation_memory_write", "allow"))))))
	if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Growing note", "now", float64(1000))
	for _, q := range []*j.Object{j.New("command", "create"), j.New("command", "append", "role", "assistant", "content", strings.Repeat("History ", 450), "requestId", "history"), j.New("command", "append", "role", "user", "content", "Current question", "requestId", "question")} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(q)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.conversationState("working-memory", fields.Copy().Merge(j.New("command", "write", "content", "Small note"))); err != nil {
		t.Fatal(err)
	}
	c, err := h.prepareChatContext(context.Background(), "user-1", j.New("sessionId", "chat", "messages", []any{}, "maxTokens", float64(256)), "growing-note")
	if err != nil {
		t.Fatal(err)
	}
	defer c.exposure.close()
	tools, err := c.exposure.definitions("visible")
	if err != nil {
		t.Fatal(err)
	}
	messages := newChatMessages(c)
	first, err := messages.prepare(6000, tools, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("working-memory", fields.Copy().Merge(j.New("command", "write", "content", strings.Repeat("Working note ", 250)))); err != nil {
		t.Fatal(err)
	}
	second, err := messages.prepare(6000, tools, false)
	if err != nil {
		t.Fatal(err)
	}
	firstWire, secondWire := string(j.Encode(first.Get("messages"))), string(j.Encode(second.Get("messages")))
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(firstWire, "History History") || strings.Contains(secondWire, "History History") || !strings.Contains(secondWire, "Current question") || strings.Contains(secondWire, "Small note") || strings.Count(secondWire, "conversation_note") != 1 || !strings.Contains(secondWire, "Working note") {
		t.Fatal("refreshed runtime state was not budgeted before source selection", firstWire, secondWire)
	}
	if len(queries) < 2 || len(queries[len(queries)-1]) != 1 || queries[len(queries)-1][0] != "Current question" {
		t.Fatal("recall queried history already evicted by the refreshed note", string(j.Encode(queries)))
	}
}

func preparedContextMessages(t *testing.T, h *Handler, user, id string) (*chatExecutionContext, []any) {
	t.Helper()
	c, err := h.prepareChatContext(t.Context(), user, j.New("sessionId", id, "messages", []any{}), "inspection-"+uuid())
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := c.exposure.close(); err != nil {
			t.Error(err)
		}
	}()
	selected, err := newChatMessages(c).prepare(200000, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	return c, values(selected.Get("messages"))
}

func TestNativePrivateWorkersKeepInputInRuntimeAndSelectTheirOwnTemplateAndModel(t *testing.T) {
	for _, profile := range []string{"inner_thought", "inner_autonomy"} {
		t.Run(profile, func(t *testing.T) {
			h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Context inspection generated inference") })
			thinkingDevice(t, h, j.New("innerVoiceModel", "chosen-inner", "recentHistoryPercent", 100))
			identity := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "save", "target", "user", "content", "USER_CONTEXT_MARKER", "expected", 0, "user", "clara", "callId", "private-context-user"))
			if identity.Has("error") {
				t.Fatal(identity)
			}
			seedThinkingChat(t, h, "clara", "worker", j.New("system", j.New("kind", "worker", "jobId", "branch", "ownerUserId", "clara", "profile", profile)), 1000)
			fields := j.New("directory", filepath.Join(h.root, "users/clara/chats"), "sessionId", "worker", "userId", "clara")
			if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", "PRIVATE_BRANCH_INPUT", "requestId", "private-input", "now", 2000))); err != nil {
				t.Fatal(err)
			}
			path, err := conversations.Path(filepath.Join(h.root, "users/clara/chats"), "worker")
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			c, messages := preparedContextMessages(t, h, "clara", "worker")
			wanted := "CONTEXT_SUBCONSCIOUS.md"
			if profile == "inner_autonomy" {
				wanted = "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"
			}
			if c.route.Get("model") != "chosen-inner" || !strings.Contains(string(j.Encode(c.frame)), wanted) {
				t.Fatal("Private worker lost its configured route/template", c.route)
			}
			branch := false
			for _, entry := range messages {
				m := objectValue(entry)
				if m.Get("role") == "user" {
					t.Fatal("Private worker input became an external user instruction", string(j.Encode(messages)))
				}
				content := stringValue(m.Get("content"))
				if strings.Contains(content, `"kind":"private_branch"`) && strings.Contains(content, "PRIVATE_BRANCH_INPUT") {
					branch = true
				}
			}
			if !branch || strings.Contains(string(j.Encode(messages)), "USER_CONTEXT_MARKER") {
				t.Fatal("Private branch lost runtime provenance or loaded user context", string(j.Encode(messages)))
			}
			if after, err := os.ReadFile(path); err != nil || string(after) != string(before) {
				t.Fatal("Private projection rewrote stored input", err)
			}
		})
	}
}

func TestNativeReturnedThoughtStaysSourceBoundAfterUserOrToolOnlyHistory(t *testing.T) {
	for _, toolOnly := range []bool{false, true} {
		t.Run(fmt.Sprint(toolOnly), func(t *testing.T) {
			h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
				t.Error("Read-only reflection preparation generated inference")
			})
			thinkingWakeFixture(h)
			thinkingDevice(t, h, j.New("innerVoiceModel", "chosen-inner", "recentHistoryPercent", 100))
			fields := seedThoughtSource(t, h.root, "Selected thought")
			start := invokeUntilCompleted(t, h, t.Context(), "user-1", "inner_thought_start", j.New("content", "Selected thought"), fields)
			id := stringValue(objectValue(objectValue(start.Get("result")).Get("data")).Get("session_id"))
			if start.Has("error") || id == "" {
				t.Fatal(start)
			}
			returned := invokeUntilCompleted(t, h, t.Context(), "clara", "inner_thought_return", j.New("content", "SELECTED_REFLECTION_MARKER"), j.New("profile", "inner_thought", "sessionId", id, "callId", "selected-return", "now", 3000))
			if returned.Has("error") {
				t.Fatal(returned)
			}
			role, content := "user", any("LATEST_HISTORY_MARKER")
			if toolOnly {
				role = "assistant"
				content = j.New("version", 1, "parts", []any{j.New("type", "tool_call", "id", "later_private", "name", "inner_thought_start", "args", j.New("content", "LATEST_HISTORY_MARKER")), j.New("type", "tool_result", "id", "later_private", "name", "inner_thought_start", "result", "Saved")})
			}
			directory := filepath.Join(h.root, "users/user-1/chats")
			if _, err := h.conversationState("mutation", j.New("directory", directory, "sessionId", "origin", "userId", "user-1", "command", "append", "role", role, "content", content, "requestId", "later", "now", 4000)); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(directory, "origin.md")
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			c, messages := preparedContextMessages(t, h, "user-1", "origin")
			needle := "LATEST_HISTORY_MARKER"
			if toolOnly {
				needle = "later_private"
			}
			position, latest, count := -1, -1, 0
			for index, entry := range messages {
				m := objectValue(entry)
				text := string(j.Encode(m.Get("content")))
				if strings.Contains(text, needle) {
					latest = index
				}
				if m.Get("name") == "clara_inner_reflection" {
					position = index
					count++
					if !strings.Contains(text, "SELECTED_REFLECTION_MARKER") || !strings.Contains(text, id) {
						t.Fatal("Returned reflection identity changed", text)
					}
				}
			}
			if count != 1 || latest < 0 || position <= latest || c.route.Get("model") != "queue-model" {
				t.Fatal("Returned thought changed placement or foreground selection", position, latest, count, string(j.Encode(messages)))
			}
			if after, err := os.ReadFile(path); err != nil || string(after) != string(before) {
				t.Fatal("Reflection projection changed the source transcript", err)
			}
			seedThinkingChat(t, h, "user-1", "unrelated", j.New(), 1000)
			_, unrelated := preparedContextMessages(t, h, "user-1", "unrelated")
			if strings.Contains(string(j.Encode(unrelated)), "SELECTED_REFLECTION_MARKER") {
				t.Fatal("Thought leaked into an unrelated source")
			}
			private, own := preparedContextMessages(t, h, "clara", id)
			if private.route.Get("model") != "chosen-inner" || !strings.Contains(string(j.Encode(own)), "inner_thought") || strings.Contains(string(j.Encode(own)), "autonomy_cycle") {
				t.Fatal("Private thought lost its own context/model", string(j.Encode(own)))
			}
		})
	}
}
