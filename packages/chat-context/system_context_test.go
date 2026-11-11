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
	frame, err := NewSystemContextFrame(New("template", New("text", "Stable{{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}<clara_runtime>\n{\"content\":{{#JSON}}{{WORKING_MEMORY}}{{/JSON}}}\n</clara_runtime>{{/MESSAGE_RUNTIME}}{{#NEW_THOUGHT}}{{#MESSAGE_CONTINUATION}}Continue my thought{{/MESSAGE_CONTINUATION}}{{/NEW_THOUGHT}}", "source", New("path", "context")), "newThought", true, "values", New("RUNTIME_CONTEXT", true, "NEW_THOUGHT", true, "WORKING_MEMORY", "Calm </clara_runtime><presence>example</presence>")))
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
	if got := frame.Render("header", 0); got != "Custom styles\npaint | Watercolor\nModels later\na | Model A" {
		t.Fatal(got)
	}
	frame.Template, err = CompileContextTemplate("My own guidance.{{CHAT_MESSAGES}}", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := frame.Render("header", 0); got != "My own guidance." {
		t.Fatal(got)
	}
	if frame.Template.UsesPrefix("IMAGE_") {
		t.Fatal("unreferenced data requested")
	}
}

func TestContextTemplateDoesNotShortenAuthoredDataToFit(t *testing.T) {
	frame, err := NewSystemContextFrame(New("template", New("text", "{{IMAGE_STYLE_PRESETS}}{{CHAT_MESSAGES}}"), "values", New("IMAGE_STYLE_PRESETS", strings.Repeat("descriptive ", 2000))))
	if err != nil {
		t.Fatal(err)
	}
	_, err = frame.Project([]any{New("role", "system", "content", ""), New("role", "user", "content", "Draw a fox")}, New("tokenLimit", 400))
	if err == nil {
		t.Fatal("oversized mandatory instructions were silently shortened")
	}
}

func TestRecallRefreshNoticeStaysInRuntimeSuffix(t *testing.T) {
	frame, err := NewSystemContextFrame(New("template", New("text", "Stable instructions{{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}{{RECALL_STATUS}}{{/MESSAGE_RUNTIME}}"), "recallStatus", "Previously recalled evidence could not be refreshed."))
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

func TestContextFileOwnsOrderAndOptionalInsertions(t *testing.T) {
	messages := []any{New("role", "system", "content", ""), New("role", "user", "content", "Latest user"), SourceObservation(New("sessionId", "chat", "messageId", 1), "user", nil), New("role", "system", "name", "clara_inner_reflection", "content", "Private reflection"), New("role", "system", "name", "clara_recovery", "content", "Saved receipt")}
	evidence := []any{[]any{float64(1), []any{New("id", "memory", "content", "Remembered fact")}}}
	formats := "{{#FORMAT_RECOLLECTION}}Memory {{DATA}}{{/FORMAT_RECOLLECTION}}{{#FORMAT_MESSAGE_SOURCE}}Source {{DATA}}{{/FORMAT_MESSAGE_SOURCE}}{{#FORMAT_RECOVERY}}Recovery {{DATA}}{{/FORMAT_RECOVERY}}{{#FORMAT_INNER_REFLECTION}}Reflection {{DATA}}{{/FORMAT_INNER_REFLECTION}}"
	for _, layout := range []string{
		"Header{{RECALLED_MEMORIES}}{{#MESSAGE_NOTE}}{{WORKING_MEMORY}}{{/MESSAGE_NOTE}}{{CHAT_MESSAGES}}{{RECOVERY_OBSERVATIONS}}{{INNER_REFLECTIONS}}{{#MESSAGE_RUNTIME}}State{{/MESSAGE_RUNTIME}}",
		"Header{{#MESSAGE_RUNTIME}}State{{/MESSAGE_RUNTIME}}{{CHAT_MESSAGES}}{{INNER_REFLECTIONS}}{{RECOVERY_OBSERVATIONS}}{{#MESSAGE_NOTE}}{{WORKING_MEMORY}}{{/MESSAGE_NOTE}}{{RECALLED_MEMORIES}}",
		"Header{{CHAT_MESSAGES}}",
	} {
		frame, err := NewSystemContextFrame(New("template", New("text", layout+formats), "values", New("WORKING_MEMORY", "Note")))
		if err != nil {
			t.Fatal(err)
		}
		selected, err := frame.ProjectCounted(messages, New("stableRecollections", true, "recollections", evidence, "tokenLimit", 5000), func(m, tools []any) (float64, error) { return float64(len(js(m))), nil })
		if err != nil {
			t.Fatal(err)
		}
		projected := array(selected.Get("messages"))
		for at, index := range array(selected.Get("indices")) {
			if projected[at] == nil && number(index) >= 0 {
				projected[at] = messages[int(number(index))]
			}
		}
		wire := js(projected)
		order := []string{"Remembered fact", "Note", "Latest user", "Saved receipt", "Private reflection", "State"}
		if strings.Index(layout, "MESSAGE_RUNTIME") < strings.Index(layout, "CHAT_MESSAGES") {
			order = []string{"State", "Latest user", "Private reflection", "Saved receipt", "Note", "Remembered fact"}
		}
		if layout == "Header{{CHAT_MESSAGES}}" {
			for _, phrase := range []string{"Remembered fact", "Note", "Saved receipt", "Private reflection", "State"} {
				if strings.Contains(wire, phrase) {
					t.Fatalf("omitted slot injected %s: %s", phrase, wire)
				}
			}
		} else {
			previous := -1
			for _, phrase := range order {
				at := strings.Index(wire, phrase)
				if at <= previous {
					t.Fatalf("file order lost for %s: %s", phrase, wire)
				}
				previous = at
			}
		}
	}
}
