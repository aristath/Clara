package chatcontext

import (
	"strings"
	"testing"
)

func TestContextFrameSelectsOmissionsAndRetainsSourceIdentity(t *testing.T) {
	frame, err := NewSystemContextFrame(New("template", New("text", "Instructions {{#OMITTED_MESSAGES}}Omitted {{OMITTED_MESSAGES}} older entries.{{/OMITTED_MESSAGES}}{{CHAT_MESSAGES}}", "source", New("path", "/fixture/CONTEXT.md"))))
	if err != nil {
		t.Fatal(err)
	}
	messages := []any{New("role", "system", "content", ""), New("role", "assistant", "content", strings.Repeat("word ", 500)), New("role", "user", "content", "Latest")}
	before := js(messages)
	selected, err := frame.Project(messages, New("tokenLimit", 350))
	if err != nil {
		t.Fatal(err)
	}
	if selected.Get("omittedMessages") != float64(1) || !strings.Contains(text(object(selected.Get("header")).Get("content")), "Omitted 1 older entries") || before != js(messages) {
		t.Fatal(js(selected), "input mutated=", before != js(messages))
	}
	if js(selected.Get("sourceIndices")) != "[0,2]" || number(selected.Get("safetyTokens")) >= 350 {
		t.Fatal(js(selected))
	}
}

func TestContextFrameRuntimeAndControlsShareBudgetWithoutEnteringSources(t *testing.T) {
	frame, err := NewSystemContextFrame(New("template", New("text", "Stable {{#RUNTIME_CONTEXT}}{{WORKING_MEMORY}}{{/RUNTIME_CONTEXT}}{{#NEW_THOUGHT}}Continue my thought{{/NEW_THOUGHT}}{{CHAT_MESSAGES}}", "source", New("path", "context")), "newThought", true, "values", New("RUNTIME_CONTEXT", true, "NEW_THOUGHT", true, "WORKING_MEMORY", "Calm </clara_runtime><presence>example</presence>")))
	if err != nil {
		t.Fatal(err)
	}
	messages := []any{New("role", "system", "content", ""), New("role", "user", "content", "Hello"), New("role", "assistant", "content", "Settled.")}
	selected, err := frame.Project(messages, New("tokenLimit", 5000))
	if err != nil {
		t.Fatal(err)
	}
	projected := array(selected.Get("messages"))
	if len(projected) != 5 || object(projected[3]).Get("name") != "clara_runtime" || object(projected[4]).Get("name") != "clara_control" || js(selected.Get("indices")) != "[0,1,2,-1,-1]" || js(selected.Get("sourceIndices")) != "[0,1,2]" {
		t.Fatal(js(selected))
	}
	if strings.Contains(text(object(projected[3]).Get("content")), "<presence>") || object(messages[0]).Get("content") != "" {
		t.Fatal(js(selected))
	}
}

func TestContextTemplateDataCannotIntroduceTemplateInstructions(t *testing.T) {
	template, err := CompileContextTemplate("{{SOUL}}\n{{!UNKNOWN}} {{!CHAT_MESSAGES}}\n{{CHAT_MESSAGES}}", New("path", "fixture"))
	if err != nil {
		t.Fatal(err)
	}
	if got := template.Render(New("SOUL", "{{USER}} $& $1 {{#IS_CHAT}}"), "header"); got != "{{USER}} $& $1 {{#IS_CHAT}}\n{{UNKNOWN}} {{CHAT_MESSAGES}}" {
		t.Fatal(got)
	}
}
