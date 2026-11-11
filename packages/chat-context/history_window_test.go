package chatcontext

import (
	conversations "github.com/aristath/go-conversations"
	"strings"
	"testing"
)

func TestHistoryWindowKeepsWholeToolGroupsAndIndependentMemory(t *testing.T) {
	messages := []any{
		New("role", "system", "content", "SOUL"),
		New("role", "user", "content", strings.Repeat("a", 16)),
		New("role", "assistant", "content", "", "tool_calls", []any{New("id", "call", "type", "function", "function", New("name", "read", "arguments", "{}"))}),
		New("role", "tool", "tool_call_id", "call", "content", strings.Repeat("b", 32)),
		New("role", "user", "content", "recent-u"),
		New("role", "assistant", "content", "recent-a"),
		New("role", "user", "content", "current!"),
	}
	refs := []any{nil, New("messageId", 1), New("messageId", 2), New("messageId", 2), New("messageId", 3), New("messageId", 4), New("messageId", 5)}
	count := func(messages, tools []any) (float64, error) {
		n := 0
		for _, value := range messages {
			n += len(text(object(value).Get("content")))
		}
		return float64(n), nil
	}
	options := New("tokenLimit", 1000, "historyTokenLimit", 30, "references", refs, "stableRecollections", true, "layout", []any{New("kind", "header", "content", "SOUL"), New("kind", "RECALLED_MEMORIES"), New("kind", "MESSAGE_NOTE", "content", "NOTE"), New("kind", "CHAT_MESSAGES")}, "formats", New("FORMAT_RECOLLECTION", "<clara_recollection>\n{{DATA}}\n</clara_recollection>"), "recollections", []any{[]any{float64(1), []any{New("id", "memory", "content", "Remember me")}}})
	selected, err := RollingCounted(messages, options, count)
	if err != nil {
		t.Fatal(err)
	}
	indices, patches := array(selected.Get("indices")), array(selected.Get("messages"))
	wire := []*Object{}
	for at, value := range indices {
		index := int(number(value))
		m := object(patches[at])
		if m == nil && index >= 0 {
			m = object(messages[index])
		}
		wire = append(wire, m)
	}
	if len(wire) != 6 || wire[0].Get("content") != "SOUL" || wire[1].Get("name") != "recalled_memory" || wire[2].Get("content") != "NOTE" || wire[3].Get("content") != "recent-u" || wire[5].Get("content") != "current!" {
		t.Fatal("expected stable instructions, retained memory, note, and whole recent messages", selected)
	}
	if number(selected.Get("omittedMessages")) != 3 {
		t.Fatal("old tool call and result must leave together", selected)
	}
	// A current request larger than the history allowance remains intact, while
	// the full prompt still has to fit the real model budget.
	options.Set("historyTokenLimit", float64(0))
	selected, err = RollingCounted(messages, options, count)
	if err != nil || len(array(selected.Get("indices"))) != 4 {
		t.Fatal("current request was cut or memory was tied to evicted history", selected, err)
	}
}

func TestHistoryViewKeepsOriginalWordsAndRetrievableBoundedToolEvidence(t *testing.T) {
	message := New("id", 42, "role", "assistant", "content", conversations.NormalizeContent(New("parts", []any{
		New("type", "text", "text", "Original words, unchanged."),
		New("type", "tool_call", "id", "call", "name", "read_file", "args", New("path", "source")),
		New("type", "tool_result", "id", "call", "name", "read_file", "result", strings.Repeat("Original tool evidence ", 2000)),
	})))
	before := js(message)
	view := HistoryView(message, 512)
	if prose(array(view.Get("segments"))) != "Original words, unchanged." || js(message) != before {
		t.Fatal("dialogue or source changed", view)
	}
	wire := js(view)
	if !strings.Contains(wire, "message:42:result:call") || !strings.Contains(wire, "result_id") || strings.Contains(wire, strings.Repeat("Original tool evidence ", 50)) {
		t.Fatal("unbounded or unretrievable tool evidence", view)
	}
}

func TestConversationNoteAndOmissionCounterDoNotChangeStableHeader(t *testing.T) {
	template, err := CompileContextTemplate("SOUL\n{{#MESSAGE_NOTE}}{{#WORKING_MEMORY_AVAILABLE}}Guide. Note: {{WORKING_MEMORY}}{{/WORKING_MEMORY_AVAILABLE}}{{/MESSAGE_NOTE}}{{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}{{#OMITTED_MESSAGES}}Omitted {{OMITTED_MESSAGES}}{{/OMITTED_MESSAGES}}{{/MESSAGE_RUNTIME}}", nil)
	if err != nil {
		t.Fatal(err)
	}
	values := New("WORKING_MEMORY_AVAILABLE", true, "RUNTIME_CONTEXT", true, "WORKING_MEMORY", "Goal and decisions", "OMITTED_MESSAGES", 3)
	header := template.Render(values, "header")
	values.Set("OMITTED_MESSAGES", float64(8))
	if template.Render(values, "header") != header || strings.Contains(header, "Note:") || strings.Contains(header, "Omitted") {
		t.Fatal("mutable context changed stable instructions", header)
	}
	if !strings.Contains(template.Render(values, "conversationNote"), "Note: Goal and decisions") || !strings.Contains(template.Render(values, "runtime"), "Omitted 8") {
		t.Fatal("note or omission notice lost")
	}
}

func TestStableMemoryBudgetDoesNotExposeAnObsoleteVersion(t *testing.T) {
	options := New("layout", []any{New("kind", "header", "content", "SOUL"), New("kind", "RECALLED_MEMORIES"), New("kind", "CHAT_MESSAGES")}, "formats", New("FORMAT_RECOLLECTION", "{{DATA}}"), "stableRecollections", true, "recollections", []any{[]any{float64(1), []any{
		New("id", "record", "content", "Old fact"),
		New("id", "record", "content", "Corrected fact", "update", true),
	}}})
	header := []projected{{message: New("role", "system", "content", "SOUL"), index: 0}}
	out, omitted := stableContextPrefix(header, options, 1)
	if len(out) != 1 || len(omitted) != 2 {
		t.Fatal("capacity cutoff kept stale evidence without its correction", out, omitted)
	}
	out, omitted = stableContextPrefix(header, options, 2)
	if len(out) != 3 || len(omitted) != 0 {
		t.Fatal("complete evidence history was not retained", out, omitted)
	}
}
