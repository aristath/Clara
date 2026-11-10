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
	if selected.Get("omittedMessages") != float64(1) || (strings.Contains(text(object(selected.Get("header")).Get("content")), "Omitted") || !strings.Contains(js(selected.Get("messages")), "Omitted 1 older entries")) || before != js(messages) {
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

func TestImageTemplateControlsPlacementAndEmptyCategories(t *testing.T) {
	values := New("IMAGE_MODELS", "a | Model A", "IMAGE_STYLE_PRESETS", "paint | Watercolor", "IMAGE_CONTENT_PRESETS", "", "IMAGE_SCENE_PRESETS", "")
	frame, err := NewSystemContextFrame(New("template", New("text", "Custom styles\n{{IMAGE_STYLE_PRESETS}}\nModels later\n{{IMAGE_MODELS}}{{#IMAGE_CONTENT_PRESETS}}Content: {{IMAGE_CONTENT_PRESETS}}{{/IMAGE_CONTENT_PRESETS}}{{CHAT_MESSAGES}}"), "values", values))
	if err != nil {
		t.Fatal(err)
	}
	if got := frame.Render("header", 0, false); got != "Custom styles\npaint | Watercolor\nModels later\na | Model A" {
		t.Fatal(got)
	}
	frame.Template, err = CompileContextTemplate("My own guidance.{{CHAT_MESSAGES}}", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := frame.Render("header", 0, false); got != "My own guidance." {
		t.Fatal(got)
	}
	if frame.Template.UsesPrefix("IMAGE_") {
		t.Fatal("unreferenced data requested")
	}
}

func TestCompactImageValuesRespectRuntimeAndControlPlacement(t *testing.T) {
	for _, section := range []string{"RUNTIME_CONTEXT", "NEW_THOUGHT"} {
		t.Run(section, func(t *testing.T) {
			frame, err := NewSystemContextFrame(New("template", New("text", "Keep my heading.{{#"+section+"}}{{IMAGE_STYLE_PRESETS}}{{/"+section+"}}{{CHAT_MESSAGES}}"), "values", New(section, true, "IMAGE_STYLE_PRESETS", "paint | "+strings.Repeat("descriptive ", 2000)), "compactValues", New("IMAGE_STYLE_PRESETS", "paint | Short description"), "newThought", true))
			if err != nil {
				t.Fatal(err)
			}
			selected, err := frame.Project([]any{New("role", "system", "content", ""), New("role", "user", "content", "Draw a fox")}, New("tokenLimit", 400))
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(js(selected.Get("messages")), "paint | Short description") || !strings.Contains(js(selected.Get("header")), "Keep my heading.") || strings.Contains(js(selected.Get("messages")), "descriptive") {
				t.Fatal(js(selected))
			}
		})
	}
}

func TestRecallRefreshNoticeStaysInRuntimeSuffix(t *testing.T) {
	frame, err := NewSystemContextFrame(New("template", New("text", "Stable instructions{{CHAT_MESSAGES}}"), "recallStatus", "Previously recalled evidence could not be refreshed."))
	if err != nil {
		t.Fatal(err)
	}
	messages := []any{New("role", "system", "content", ""), New("role", "user", "content", "Current question")}
	selected, err := frame.Project(messages, New("tokenLimit", 5000))
	if err != nil {
		t.Fatal(err)
	}
	projected := array(selected.Get("messages"))
	if object(selected.Get("header")).Get("content") != "Stable instructions" || len(projected) != 3 || !strings.Contains(text(object(projected[2]).Get("content")), frame.RecallStatus) {
		t.Fatal(js(selected))
	}
	frame.RecallStatus = ""
	selected, err = frame.Project(messages, New("tokenLimit", 5000))
	if err != nil || len(array(selected.Get("messages"))) != 2 {
		t.Fatal("recovered notice retained", js(selected), err)
	}
}
