package chatcontext

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestTemplatesKeepIndependentWholeOverridesAndRejectInvalidExistingSources(t *testing.T) {
	root, app := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for mode, file := range map[string]string{"chat": "CONTEXT.md", "subconscious": "CONTEXT_SUBCONSCIOUS.md", "autonomy": "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"} {
		write(filepath.Join(app, "data", file), "Default "+mode+" {{SOUL}}{{CHAT_MESSAGES}}")
	}
	write(filepath.Join(root, "CONTEXT.md"), "Foreground {{SOUL}}{{CHAT_MESSAGES}}")
	for _, mode := range []string{"chat", "subconscious", "autonomy"} {
		t.Run(mode, func(t *testing.T) {
			filename := text(object(templateRegistry.Get("files")).Get(mode))
			path := filepath.Join(root, filename)
			initial, err := LoadContextTemplate(root, app, mode)
			if err != nil {
				t.Fatal(err)
			}
			if mode != "chat" && (initial.Source.Get("kind") != "default" || strings.Contains(initial.Render(New("SOUL", "Identity"), "header"), "Foreground")) {
				t.Fatal("private mode inherited foreground override", js(initial.Source))
			}
			write(path, "First {{SOUL}}{{CHAT_MESSAGES}}")
			first, err := LoadContextTemplate(root, app, mode)
			if err != nil {
				t.Fatal(err)
			}
			write(path, "Other {{SOUL}}{{CHAT_MESSAGES}}")
			next, err := LoadContextTemplate(root, app, mode)
			if err != nil {
				t.Fatal(err)
			}
			if first.Render(New("SOUL", "Identity"), "header") != "First Identity" || next.Render(New("SOUL", "Identity"), "header") != "Other Identity" || first.Source.Get("sha256") == next.Source.Get("sha256") || next.Source.Get("path") != path || next.Source.Get("kind") != "override" {
				t.Fatal("same-size edit mutated prior snapshot or lost provenance", js(first.Source), js(next.Source))
			}
			write(path, "{{UNKNOWN}}{{CHAT_MESSAGES}}")
			if _, err := LoadContextTemplate(root, app, mode); err == nil || !strings.Contains(err.Error(), filename+":1: Unknown placeholder") {
				t.Fatal("invalid existing override fell back", err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
			if _, err := LoadContextTemplate(root, app, mode); err == nil || !strings.Contains(err.Error(), "Cannot read context template") {
				t.Fatal("unreadable existing source fell back", err)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			restored, err := LoadContextTemplate(root, app, mode)
			if err != nil || restored.Source.Get("kind") != "default" || restored.Render(New("SOUL", "Identity"), "header") != "Default "+mode+" Identity" {
				t.Fatal("explicit override removal did not restore shipped default", restored, err)
			}
		})
	}
}

func TestTemplateGrammarAndDocumentedRegistryKeepPackagedModesValid(t *testing.T) {
	valid, err := CompileContextTemplate("{{#IS_CHAT}}Chat {{#USER}}{{USER}}{{/USER}}{{/IS_CHAT}}{{^IS_CHAT}}Tool{{/IS_CHAT}}{{CHAT_MESSAGES}}", nil)
	if err != nil || valid.Render(New("IS_CHAT", true, "USER", "John"), "header") != "Chat John" || valid.Render(New("IS_CHAT", false), "header") != "Tool" {
		t.Fatal("optional value-presence sections changed", err)
	}
	for _, text := range []string{"{{#IS_CHAT}}{{UNKNOWN}}{{/IS_CHAT}}{{CHAT_MESSAGES}}", "{{AVAILABLE_TOOL_NAMES}}{{CHAT_MESSAGES}}", "{{DATE_TIME}}{{CHAT_MESSAGES}}", "{{CHAT_MESSAGES}}{{CHAT_MESSAGES}}", "{{#USER}}{{CHAT_MESSAGES}}{{/USER}}", "{{#USER}}unclosed {{CHAT_MESSAGES}}", "{{/USER}}{{CHAT_MESSAGES}}", "{{#USER}}{{/SOUL}}{{CHAT_MESSAGES}}", "{{ SOUL }}{{CHAT_MESSAGES}}", "{{YEAR + 1}}{{CHAT_MESSAGES}}", "{{SOUL}{{CHAT_MESSAGES}}"} {
		if _, err := CompileContextTemplate(text, New("path", "fixture")); err == nil || !strings.Contains(err.Error(), "Invalid context template") {
			t.Fatal("invalid/inactive structure accepted", text, err)
		}
	}
	app, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	guide, err := os.ReadFile(filepath.Join(app, "docs/context.md"))
	if err != nil {
		t.Fatal(err)
	}
	documented := []string{}
	for _, match := range regexp.MustCompile("(?m)^### `\\{\\{([A-Z_]+)\\}\\}`").FindAllStringSubmatch(string(guide), -1) {
		documented = append(documented, match[1])
	}
	registered := []string{}
	for _, name := range array(templateRegistry.Get("placeholders")) {
		registered = append(registered, text(name))
	}
	slices.Sort(documented)
	slices.Sort(registered)
	if !slices.Equal(documented, registered) {
		t.Fatal("documented placeholder registry diverged", documented, registered)
	}
	for _, mode := range []string{"chat", "subconscious", "autonomy"} {
		template, err := LoadContextTemplate(t.TempDir(), app, mode)
		if err != nil {
			t.Fatal(err)
		}
		base := New("IS_CHAT", true, "TOOLS_ENABLED", true, "RUNTIME_CONTEXT", true, "TODOS_AVAILABLE", true, "EVENTS_AVAILABLE", true, "WORKING_MEMORY_AVAILABLE", true, "SESSION_ID", "chat", "VOICE_PREFERENCES", "LISTENING_VALUE")
		populated := base.Copy().Merge(New("TODOS", "TODO_VALUE", "EVENTS", "EVENT_VALUE", "ROOM", "ROOM_VALUE", "WORKING_MEMORY", "NOTE_VALUE", "OMITTED_MESSAGES", float64(12)))
		header := template.Render(base, "header")
		if header != template.Render(populated, "header") {
			t.Fatal("mutable state changed reusable header", mode)
		}
		runtime, note := template.Render(populated, "runtime"), template.Render(populated, "conversationNote")
		for _, marker := range []string{"TODO_VALUE", "EVENT_VALUE", "ROOM_VALUE", "12 older context entries"} {
			if !strings.Contains(runtime, marker) || strings.Contains(header, marker) {
				t.Fatal("state lost/moved into header", mode, marker)
			}
		}
		if !strings.Contains(note, "NOTE_VALUE") || strings.Contains(runtime, "LISTENING_VALUE") {
			t.Fatal("note or voice placement changed", mode)
		}
		unavailable := populated.Copy().Merge(New("TODOS_AVAILABLE", false, "EVENTS_AVAILABLE", false, "WORKING_MEMORY_AVAILABLE", false))
		hidden := template.Render(unavailable, "runtime") + template.Render(unavailable, "conversationNote")
		for _, marker := range []string{"TODO_VALUE", "EVENT_VALUE", "NOTE_VALUE"} {
			if strings.Contains(hidden, marker) {
				t.Fatal("unavailable source exposed state", mode, marker)
			}
		}
		empty := template.Render(base, "runtime") + template.Render(base, "conversationNote")
		for _, notice := range []string{"No open TODO reminders.", "No calendar events included", "No conversation note included"} {
			if !strings.Contains(empty, notice) {
				t.Fatal("available empty-state guidance lost", mode, notice)
			}
		}
		if mode != "chat" {
			branch := base.Copy().Merge(New("NEW_THOUGHT", true, "PRIVATE_WORKER", true))
			cue := template.Render(branch, "newThought")
			if !strings.Contains(cue, "continuation of the same delegated branch") || strings.Contains(cue, "choose an available ending") {
				t.Fatal("private branch inherited parent continuation controls", mode, cue)
			}
		}

		if mode == "chat" {
			thought := base.Copy().Merge(New("NEW_THOUGHT", true))
			if got := template.Render(thought, "newThought"); got != "No new user message has arrived. Your previous generation has finished. Continue and generate a follow-up thought, a continuation." {
				t.Fatal("button continuation cue changed", got)
			}
			thought.Set("FOLLOW_UP", true)
			if !strings.Contains(template.Render(thought, "newThought"), "You scheduled this follow-up yourself.") || strings.Contains(template.Render(thought, "header"), "You scheduled this follow-up yourself.") {
				t.Fatal("follow-up controls misplaced")
			}
			thought.Set("NEW_THOUGHT", false)
			if template.Render(thought, "newThought") != "" {
				t.Fatal("ordinary request inherited continuation control")
			}
		}
	}
}

func TestCurrentRuntimeReplacementRetainsStablePrefixSourcesAndFinalOmissionBudget(t *testing.T) {
	snapshot := New("template", New("text", "Stable{{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}{{#OMITTED_MESSAGES}}Omitted {{OMITTED_MESSAGES}}. {{/OMITTED_MESSAGES}}{{WORKING_MEMORY}}{{/MESSAGE_RUNTIME}}{{#NEW_THOUGHT}}{{#MESSAGE_CONTINUATION}}Continue my thought{{/MESSAGE_CONTINUATION}}{{/NEW_THOUGHT}}"), "newThought", true, "values", New("RUNTIME_CONTEXT", true, "NEW_THOUGHT", true, "WORKING_MEMORY", strings.Repeat("Current note ", 12)), "omittedMessages", float64(2))
	frame, err := NewSystemContextFrame(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	messages := []any{New("role", "system", "content", ""), New("role", "assistant", "content", strings.Repeat("Old discussion ", 300)), New("role", "user", "content", "Current question")}
	before := js(messages)
	first, err := frame.Project(messages, New("tokenLimit", 1000))
	if err != nil {
		t.Fatal(err)
	}
	wire := array(first.Get("messages"))
	runtime := object(wire[len(wire)-2])
	control := object(wire[len(wire)-1])
	if js(first.Get("sourceIndices")) != "[0,2]" || runtime.Get("name") != "clara_runtime" || control.Get("name") != "clara_control" || !strings.Contains(text(runtime.Get("content")), "Omitted 3.") || !strings.Contains(text(runtime.Get("content")), "Current note") || number(first.Get("safetyTokens")) >= 1000 || js(messages) != before {
		t.Fatal("runtime/control/source budget changed", js(first), err)
	}
	nextSnapshot := object(j.Clone(snapshot))
	object(nextSnapshot.Get("values")).Set("WORKING_MEMORY", "Replacement note")
	next, err := NewSystemContextFrame(nextSnapshot)
	if err != nil {
		t.Fatal(err)
	}
	projected, err := next.Project(messages, New("tokenLimit", 1000))
	if err != nil {
		t.Fatal(err)
	}
	if object(projected.Get("header")).Get("content") != object(first.Get("header")).Get("content") || strings.Contains(js(projected.Get("messages")), "Current note") || !strings.Contains(js(first.Get("messages")), "Current note") {
		t.Fatal("refresh changed prefix or prior immutable frame", js(projected))
	}
	object(nextSnapshot.Get("values")).Set("WORKING_MEMORY", strings.Repeat("Too much current state ", 1000))
	oversize, err := NewSystemContextFrame(nextSnapshot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := oversize.Project(messages, New("tokenLimit", 1000)); err == nil {
		t.Fatal("essential runtime was silently evicted")
	}
}
