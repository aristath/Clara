package response

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"sync"
	"testing"
)

func TestCalculationsPreserveInputAcrossConcurrentCalls(t *testing.T) {
	q := New("op", "reasoning-push", "args", []any{nil, "Before <think>held", false})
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
func TestHeldReasoningUsesSmallStateAndReturnsRawPieces(t *testing.T) {
	first, _ := Run(New("op", "reasoning-push", "args", []any{nil, "<think>" + string(make([]byte, 10000)), false}))
	reply := obj(first)
	if len(j.Encode(reply.Get("state"))) > 300 {
		t.Fatal("parser state retained the held body")
	}
	if len(arr(reply.Get("parts"))) == 0 {
		t.Fatal("held bytes were lost")
	}
}

func TestChatIndexesAreCanonicalAndFragmentsAreRetained(t *testing.T) {
	value, err := Run(New("op", "chat-calls", "args", []any{[]any{New("index", "2", "id", "c", "function", New("name", "read", "arguments", "{")), New("function", New("arguments", "}"))}}))
	if err != nil {
		t.Fatal(err)
	}
	calls := arr(value)
	if len(calls) != 1 || obj(calls[0]).Get("index") != float64(2) || obj(obj(calls[0]).Get("function")).Get("arguments") != "{}" {
		t.Fatalf("lost fragment or index: %s", js(value))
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

func TestStringConcatenationBoundariesAcceptEquivalentNumericText(t *testing.T) {
	for _, operation := range []string{"reasoning-push", "source-push"} {
		value, err := Run(New("op", operation, "args", []any{nil, 3, false}))
		if err != nil {
			t.Fatal(err)
		}
		reply := obj(value)
		if operation == "source-push" {
			if reply.Get("output") != "3" {
				t.Fatal("numeric source text lost")
			}
		} else {
			parts := arr(reply.Get("parts"))
			if len(parts) != 1 || obj(parts[0]).Get("text") != "3" {
				t.Fatal("numeric response text lost")
			}
		}
	}
}
