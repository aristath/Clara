package domains

import (
	chatcontext "github.com/aristath/go-chat-context"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestNativeContextModesKeepIdentityPermissionsAndEditableSources(t *testing.T) {
	h := taskApplication(t, t.TempDir(), contextApp(t), "user-1", nil)
	defer h.Close()
	seedIdentityToolDefinition(t, h, j.New("modules", j.New("SOUL-CORE.md", "SOUL_MARKER", "SOUL-CORE-SUBCONSCIOUS.md", "SOUL_MARKER"), "compositions", j.New("chat", []any{"SOUL-CORE.md"}, "subconscious", []any{"SOUL-CORE-SUBCONSCIOUS.md"}, "autonomy", []any{"SOUL-CORE-SUBCONSCIOUS.md"})), 0)
	if reply := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "save", "target", "user", "user", "user-1", "content", "USER_MARKER", "expected", 0, "callId", "context-user")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if reply := finishDomain(h, j.New("domain", "presence", "op", "write", "text", "ROOM_MARKER", "invocationId", "context-room", "at", float64(time.Now().UnixMilli()))); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := os.WriteFile(filepath.Join(h.root, "INNER_THOUGHT.md"), []byte("INNER_MARKER"), 0600); err != nil {
		t.Fatal(err)
	}
	client := &agendaClient{h: h}
	for _, domain := range []string{"todos", "events"} {
		input := j.New("title", "TODO_MARKER", "dueAt", time.Now().Add(time.Hour).Format(time.RFC3339))
		if domain == "events" {
			input = j.New("title", "EVENT_MARKER", "at", time.Now().Add(time.Hour).Format(time.RFC3339))
		}
		if _, err := client.call(t, j.New("domain", domain, "directory", filepath.Join(h.root, "shared", domain), "op", "create", "input", input)); err != nil {
			t.Fatal(err)
		}
	}
	inputFor := func(id, profile string) *j.Object {
		return j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", id, "kind", "chat", "settings", j.New(), "workspace", "/tmp/context", "workingMemory", "OWN_NOTE_MARKER", "agent", j.New("systemPrompt", "AGENT_MARKER"), "forcedSkill", j.New("name", "Selected", "content", "SKILL_MARKER"), "additionalSystemPrompt", "BRANCH_INSTRUCTIONS", "availableTools", []any{"generate_speech"}, "visibleTools", []any{"edit_image"}, "discoveryToolNames", []any{"tools_list"}, "permissionScope", j.New("profile", profile, "sessionId", id, "settings", j.New("toolPermissions", j.New("profiles", j.New(profile, j.New("default", "allow", "tools", j.New()))))))
	}
	frameFor := func(input *j.Object) (*chatcontext.SystemContextFrame, *j.Object) {
		t.Helper()
		snapshot, err := h.systemContext(t.Context(), "user-1", input)
		if err != nil {
			t.Fatal(err)
		}
		frame, err := chatcontext.NewSystemContextFrame(snapshot)
		if err != nil {
			t.Fatal(err)
		}
		return frame, snapshot
	}
	for _, kind := range []string{"chat", "inner_thought", "generic", "user", "worker-thought", "worker-autonomy"} {
		t.Run(kind, func(t *testing.T) {
			meta, profile := j.New("listening_mode", "always-on", "tts_enabled", true), "chat"
			mode := "chat"
			switch kind {
			case "inner_thought":
				meta.Set("system", j.New("kind", "inner_thought", "ownerUserId", "clara"))
				profile, mode = "inner_thought", "subconscious"
			case "generic", "user":
				meta.Set("system", j.New("kind", "autonomy", "autonomyKind", kind, "ownerUserId", "user-1"))
				if kind == "generic" {
					profile, mode = "inner_autonomy", "autonomy"
				}
			case "worker-thought", "worker-autonomy":
				profile, mode = "inner_thought", "subconscious"
				if kind == "worker-autonomy" {
					profile, mode = "inner_autonomy", "autonomy"
				}
				meta.Set("system", j.New("kind", "worker", "jobId", "branch", "ownerUserId", "user-1", "profile", profile))
			}
			seedThinkingChat(t, h, "user-1", kind, meta, 1000)
			input := inputFor(kind, profile)
			frame, snapshot := frameFor(input)
			header, runtime, note := frame.Render("header", 0), frame.Render("runtime", 0), frame.Render("conversationNote", 0)
			full := header + runtime + note
			for _, marker := range []string{"SOUL_MARKER", "ROOM_MARKER", "TODO_MARKER", "EVENT_MARKER", "OWN_NOTE_MARKER", "AGENT_MARKER", "SKILL_MARKER", "session_id=" + kind, "Songya holds lasting memories across conversations"} {
				if !strings.Contains(full, marker) {
					t.Fatal("mode lost required source/guidance", mode, marker, full)
				}
			}
			for _, marker := range []string{"ROOM_MARKER", "TODO_MARKER", "EVENT_MARKER", "OWN_NOTE_MARKER"} {
				if strings.Contains(header, marker) {
					t.Fatal("mutable state entered reusable header", mode, marker)
				}
			}
			if strings.Contains(full, "USER_MARKER") != (mode == "chat") || strings.Contains(full, "INNER_MARKER") != (kind == "inner_thought") || strings.Contains(full, "Only act on pending reminders") != (kind == "user") {
				t.Fatal("mode leaked another identity/lifecycle", kind, full)
			}
			if strings.Contains(full, "tts_enabled") || strings.Contains(full, "must call generate_speech") {
				t.Fatal("legacy speech preference became policy", full)
			}
			if mode != "chat" && (strings.Index(header, "# My private thinking") > strings.Index(header, "SOUL_MARKER") || strings.Contains(header, "Continue the latest task")) {
				t.Fatal("private voice lost its boundary", header)
			}
			filename := map[string]string{"chat": "CONTEXT.md", "subconscious": "CONTEXT_SUBCONSCIOUS.md", "autonomy": "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"}[mode]
			if !strings.HasSuffix(stringValue(objectValue(objectValue(snapshot.Get("template")).Get("source")).Get("path")), filename) {
				t.Fatal("wrong native template selected", snapshot)
			}
			if strings.HasPrefix(kind, "worker-") && !strings.Contains(header, "delegated branch") {
				t.Fatal("branch inherited parent lifecycle", header)
			}
			scope := objectValue(input.Get("permissionScope"))
			objectValue(scope.Get("settings")).Set("toolPermissions", j.New("profiles", j.New(profile, j.New("default", "allow", "tools", j.New("todo_query", "deny", "conversation_memory_read", "deny")))))
			denied, _ := frameFor(input)
			hidden := denied.Render("header", 0) + denied.Render("runtime", 0) + denied.Render("conversationNote", 0)
			for _, marker := range []string{"TODO_MARKER", "OWN_NOTE_MARKER", "Things I wanted to remember", "conversation_memory_read(offset=continuation_offset)"} {
				if strings.Contains(hidden, marker) {
					t.Fatal("denied source remained in context", kind, marker)
				}
			}
			// Empty and populated mutable state leave stable instructions unchanged.
			input = inputFor(kind, profile)
			input.Set("workingMemory", "")
			empty, _ := frameFor(input)
			if empty.Render("header", 0) != header || !strings.Contains(empty.Render("conversationNote", 0), "No conversation note included") {
				t.Fatal("empty note changed guidance", kind)
			}
		})
	}
	override := filepath.Join(h.root, "CONTEXT_SUBCONSCIOUS.md")
	if err := os.WriteFile(override, []byte("First {{SOUL}} {{INNER_THOUGHT}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	first, original := frameFor(inputFor("inner_thought", "inner_thought"))
	if err := os.WriteFile(override, []byte("Other {{SOUL}} {{INNER_THOUGHT}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	next, changed := frameFor(inputFor("inner_thought", "inner_thought"))
	if first.Render("header", 0) != "First SOUL_MARKER INNER_MARKER" || next.Render("header", 0) != "Other SOUL_MARKER INNER_MARKER" || j.DeepEqual(original.Get("template"), changed.Get("template")) {
		t.Fatal("live override lost immutable snapshot", original, changed)
	}
	foreground, _ := frameFor(inputFor("chat", "chat"))
	if strings.Contains(foreground.Render("header", 0), "Other SOUL_MARKER") {
		t.Fatal("private override contaminated foreground")
	}
	if err := os.Remove(override); err != nil {
		t.Fatal(err)
	}
	events := filepath.Join(h.root, "shared/events")
	held := events + "-held"
	if err := os.Rename(events, held); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(held, events) })
	unavailable, _ := frameFor(inputFor("chat", "chat"))
	if !strings.Contains(unavailable.Render("runtime", 0), "temporarily unavailable") || strings.Contains(unavailable.Render("runtime", 0), "EVENT_MARKER") {
		t.Fatal("unavailable events became empty/old authority", unavailable)
	}
	if err := os.Rename(held, events); err != nil {
		t.Fatal(err)
	}
	repaired, _ := frameFor(inputFor("chat", "chat"))
	if !strings.Contains(repaired.Render("runtime", 0), "EVENT_MARKER") {
		t.Fatal("original events did not recover")
	}
	toolInput := inputFor("chat", "chat").Copy().Merge(j.New("kind", "tool", "toolsEnabled", false, "playbookId", "fixture", "playbookCwd", "/tmp/pipeline"))
	tool, _ := frameFor(toolInput)
	if text := tool.Render("header", 0); !strings.Contains(text, "BRANCH_INSTRUCTIONS") || !strings.Contains(text, "/tmp/pipeline") || strings.Contains(text, "SOUL_MARKER") || strings.Contains(text, "USER_MARKER") {
		t.Fatal("tool request loaded conversation identity or lost caller guidance", text)
	}
}

func TestPreparedContextImageGuidanceUsesNativePermissionsAndCurrentTemplate(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("context inspection started inference") })
	if err := os.Remove(filepath.Join(h.root, "CONTEXT.md")); err != nil {
		t.Fatal(err)
	}
	contextImageService(t, h.root)
	for _, profile := range []string{"chat", "inner_thought", "inner_autonomy"} {
		user := "user-1"
		if profile != "chat" {
			user = "clara"
		}
		meta := j.New()
		if profile == "inner_thought" {
			meta.Set("system", j.New("kind", "inner_thought", "ownerUserId", "clara"))
		}
		if profile == "inner_autonomy" {
			meta.Set("system", j.New("kind", "autonomy", "autonomyKind", "generic", "ownerUserId", "clara"))
		}
		seedThinkingChat(t, h, user, profile, meta, 1000)
		for _, allow := range []bool{true, false} {
			edit := "deny"
			if allow {
				edit = "allow"
			}
			thinkingDevice(t, h, j.New("toolPermissions", j.New("profiles", j.New(profile, j.New("default", "allow", "tools", j.New("generate_image", "deny", "edit_image", edit))))))
			c, err := h.prepareChatContext(t.Context(), user, j.New("sessionId", profile, "messages", []any{}), "image-context-"+uuid())
			if err != nil {
				t.Fatal(err)
			}
			frame, err := chatcontext.NewSystemContextFrame(c.frame)
			if err != nil {
				t.Fatal(err)
			}
			visible, err := c.exposure.definitions("visible")
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(frame.Render("header", 0), "watercolor | Soft watercolor style") != allow || slices.Contains(toolDefinitionNames(visible), any("edit_image")) != allow || slices.Contains(toolDefinitionNames(visible), any("generate_image")) {
				t.Fatal("image guidance diverged from native permission", profile, allow, stringValue(objectValue(c.frame.Get("values")).Get("IMAGE_STYLE_PRESETS")), toolDefinitionNames(visible))
			}
			if strings.Count(frame.Render("header", 0), "watercolor | ") > 1 {
				t.Fatal("shared preset duplicated in first context")
			}
			if err := c.exposure.close(); err != nil {
				t.Fatal(err)
			}
		}
	}
	// An editable template controls headings/order and may omit the catalogue.
	path := filepath.Join(h.root, "CONTEXT.md")
	if err := os.WriteFile(path, []byte("My styles:\n{{IMAGE_STYLE_PRESETS}}\nMy models:\n{{IMAGE_MODELS}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	input := j.New("kind", "tool", "visibleTools", []any{"edit_image"})
	snapshot, err := h.systemContext(t.Context(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	frame, err := chatcontext.NewSystemContextFrame(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	first := frame.Render("header", 0)
	if !strings.HasPrefix(first, "My styles:\nwatercolor | ") || !strings.Contains(first, "My models:\nfixture | ") {
		t.Fatal("template lost image placement", first)
	}
	if err := os.WriteFile(path, []byte("Only my own guidance.{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	next, err := h.systemContext(t.Context(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	edited, err := chatcontext.NewSystemContextFrame(next)
	if err != nil {
		t.Fatal(err)
	}
	if edited.Render("header", 0) != "Only my own guidance." || frame.Render("header", 0) != first {
		t.Fatal("template removal mutated prior frame or injected unused catalogue")
	}
	input.Set("toolsEnabled", false)
	if disabled, err := h.systemContext(t.Context(), "user-1", input); err != nil || objectValue(disabled.Get("values")).Get("IMAGE_STYLE_PRESETS") != nil {
		t.Fatal("disabled tools still requested image guidance", disabled, err)
	}
}

func TestContextSelectsOnlyCurrentTopicAndRecoversItsOriginalSource(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	defer h.Close()
	root := filepath.Join(h.root, "subconscious-topics")
	topic := func(command, name, content string, create bool) {
		t.Helper()
		if _, err := h.conversationState("topic", j.New("command", command, "directory", root, "name", name, "content", content, "create", create)); err != nil {
			t.Fatal(err)
		}
	}
	topic("write", "garden.md", "Seeds and soil.", true)
	topic("write", "news.md", "Stories to follow.", true)
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"), []byte("# Custom autonomy context\n{{#AUTONOMY_TOPIC}}Topic {{AUTONOMY_TOPIC_NAME}}: {{AUTONOMY_TOPIC}}{{/AUTONOMY_TOPIC}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"garden.md", "news.md"} {
		seedThinkingChat(t, h, "user-1", strings.TrimSuffix(name, ".md"), j.New("system", j.New("kind", "autonomy", "autonomyKind", "generic", "ownerUserId", "user-1", "topic", name)), 1000)
	}
	render := func(name string) (string, error) {
		snapshot, err := h.systemContext(t.Context(), "user-1", j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", strings.TrimSuffix(name, ".md")))
		if err != nil {
			return "", err
		}
		frame, err := chatcontext.NewSystemContextFrame(snapshot)
		if err != nil {
			return "", err
		}
		return frame.Render("header", 0), nil
	}
	for _, name := range []string{"garden.md", "news.md"} {
		text, err := render(name)
		own, foreign := "Seeds and soil.", "Stories to follow."
		if name == "news.md" {
			own, foreign = foreign, own
		}
		if err != nil || !strings.Contains(text, "# Custom autonomy context") || !strings.Contains(text, "Topic "+name+": "+own) || strings.Contains(text, foreign) {
			t.Fatal("topic leaked into another session", name, text, err)
		}
	}
	topic("write", "garden.md", "A different garden question.", false)
	if text, err := render("garden.md"); err != nil || !strings.Contains(text, "A different garden question.") {
		t.Fatal("topic edit not refreshed", text, err)
	}
	path := filepath.Join(root, "garden.md")
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(path+".held", path) })
	if _, err := render("garden.md"); err == nil {
		t.Fatal("unavailable selected topic became authoritative empty context")
	}
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	if text, err := render("garden.md"); err != nil || !strings.Contains(text, "A different garden question.") {
		t.Fatal("original topic did not recover", text, err)
	}
	topic("delete", "garden.md", "", false)
	if text, err := render("garden.md"); err != nil || strings.Contains(text, "A different garden question.") {
		t.Fatal("explicit topic deletion retained old content", text, err)
	}
}
