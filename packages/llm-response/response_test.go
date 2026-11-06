package response

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"sync"
	"testing"
)

func TestCalculationsPreserveInputAcrossConcurrentCalls(t *testing.T) {
	q := New("op", "model-route", "args", []any{New("kind", "chat", "profile", "inner_thought", "background", true, "settings", New("defaultModel", "configured"), "connection", New("baseUrl", "http://configured/v1", "apiKey", "fixture"))})
	before := js(q)
	var group sync.WaitGroup
	for range 16 {
		group.Go(func() {
			for range 20 {
				if _, err := Run(q); err != nil {
					t.Error(err)
				}
			}
		})
	}
	group.Wait()
	if before != js(q) {
		t.Fatal("request state mutated")
	}
}
func TestIncompleteIndexesRecoverAtTheCurrentCall(t *testing.T) {
	c := Calls{}
	c.Add(New("index", "2", "id", "a", "function", New("name", "read")), false)
	c.Add(New("index", "unknown", "function", New("arguments", "{}")), false)
	result := c.Result(false)
	if len(result) != 1 || obj(result[0]).Get("arguments") != "{}" {
		t.Fatalf("lost recoverable fragment: %s", js(result))
	}
}
func TestHeldReasoningReturnsRawPiecesWithoutRetainingItsBody(t *testing.T) {
	r := Reasoning{lineStart: true}
	parts := r.Push("<think>"+string(make([]byte, 10000)), false)
	if len(r.pending) > 7 || len(parts) == 0 {
		t.Fatal("held bytes lost or retained in pending prefix")
	}
}

func TestChatIndexesAreCanonicalAndFragmentsAreRetained(t *testing.T) {
	c := Calls{}
	c.Add(New("index", "2", "id", "c", "function", New("name", "read", "arguments", "{")), true)
	c.Add(New("function", New("arguments", "}")), true)
	calls := c.Result(true)
	if len(calls) != 1 || obj(calls[0]).Get("index") != float64(2) || obj(obj(calls[0]).Get("function")).Get("arguments") != "{}" {
		t.Fatalf("lost fragment or index: %s", js(calls))
	}
}

func TestLargeArgumentsAreAssembledWithoutChangingTheirText(t *testing.T) {
	for _, chat := range []bool{false, true} {
		c := Calls{}
		c.Add(New("index", 0, "id", "c", "function", New("name", "read", "arguments", "{\"content\":\"")), chat)
		var expected strings.Builder
		expected.WriteString("{\"content\":\"")
		for range 20000 {
			c.Add(New("index", 0, "function", New("arguments", "α🐶")), chat)
			expected.WriteString("α🐶")
		}
		c.Add(New("index", 0, "function", New("arguments", "\"}")), chat)
		expected.WriteString("\"}")
		call := obj(c.Result(chat)[0])
		if chat {
			call = obj(call.Get("function"))
		}
		if call.Get("arguments") != expected.String() {
			t.Fatal("argument fragments changed")
		}
	}
}

func TestMalformedHistoryKeepsOpaqueNumericIdentitiesDistinct(t *testing.T) {
	messages := []any{
		New("role", "assistant", "content", nil, "tool_calls", []any{New("id", 1, "type", "function", "function", New("name", "a", "arguments", "{")), New("id", 2, "type", "function", "function", New("name", "b", "arguments", "{"))}),
		New("role", "tool", "tool_call_id", 1, "content", "First"), New("role", "tool", "tool_call_id", 2, "content", "Second"),
	}
	plan := History(messages)
	if len(plan) != 4 || !strings.Contains(text(obj(obj(plan[2]).Get("message")).Get("content")), `"name":"a"`) || !strings.Contains(text(obj(obj(plan[3]).Get("message")).Get("content")), `"name":"b"`) {
		t.Fatalf("tool observations lost identity: %s", js(plan))
	}
	for i, name := range []string{"a", "b"} {
		content := obj(obj(plan[i+2]).Get("message")).Get("content")
		expected := runtime(New("kind", "tool_result", "name", name, "call_id", i+1, "result", []string{"First", "Second"}[i]))
		if content != expected {
			t.Fatalf("tool result identifier changed: %v", content)
		}
	}
}

func TestXMLKeepsStructuredParametersAndFreeText(t *testing.T) {
	calls := XML(`<tool_call><function=todo_add><parameter=tags>["house","civil-engineer"]</parameter><parameter=count>3</parameter><parameter=done>true</parameter><parameter=title>Call the engineer</parameter></function></tool_call>`)
	if len(calls) != 1 {
		t.Fatal(js(calls))
	}
	args, err := j.Decode([]byte(text(obj(calls[0]).Get("arguments"))))
	if err != nil || !j.DeepEqual(args, New("tags", []any{"house", "civil-engineer"}, "count", 3, "done", true, "title", "Call the engineer")) {
		t.Fatal(js(args), err)
	}
	calls = XML(`<tool_call><function=run-foo>{}</tool_call><tool_call><function=truncated>{</tool_call>`)
	if len(calls) != 1 || obj(calls[0]).Get("name") != "run-foo" {
		t.Fatal(js(calls))
	}
	if StripXML("Before <tool_call><function=a>{}</function></tool_call> after") != "Before  after" {
		t.Fatal("XML markup escaped prose removal")
	}
}

func TestInvalidCallEntriesDoNotDiscardValidProviderFragments(t *testing.T) {
	for _, chat := range []bool{false, true} {
		calls := Calls{}
		calls.Add(nil, chat)
		calls.Add(New("index", 0, "id", "valid", "function", New("name", "read", "arguments", "{}")), chat)
		calls.Add(nil, chat)
		if len(calls.Result(chat)) != 1 {
			t.Fatal("valid call lost", chat)
		}
	}
}
