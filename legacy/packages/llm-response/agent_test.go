package response

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAgentOwnsRequestsAndPairedToolContinuation(t *testing.T) {
	var requests []*Object
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var raw json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
			t.Error(err)
			return
		}
		value, _ := j.Decode(raw)
		request := obj(value)
		requests = append(requests, request)
		w.Header().Set("Content-Type", "text/event-stream")
		chunk := New("choices", []any{New("delta", New("content", "A red square"))})
		if len(requests) == 1 {
			chunk = New("choices", []any{New("delta", New("reasoning_content", "Inspect first", "tool_calls", []any{New("index", 0, "id", "call-one", "function", New("name", "view_image", "arguments", `{"path":"image.png"}`)), New("index", 1, "id", "ignored-batch", "function", New("name", "second", "arguments", `{}`))}))})
		}
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(chunk))
	})))
	defer provider.Close()
	events := []*Object{}
	callbacks := []string{}
	observation := New("role", "user", "content", []any{New("type", "image_url", "image_url", New("url", "data:image/png;base64,pixels"))})
	input := New("client", New("baseURL", provider.URL, "apiKey", "test"), "messages", []any{New("role", "user", "content", "Inspect the picture")}, "maxRounds", 2, "request", New("model", "selected-in-config", "contextWindow", 64000))
	err := ExecuteAgent(context.Background(), input, func(event *Object) error { events = append(events, event); return nil }, func(event *Object) (*Object, error) {
		kind := text(event.Get("type"))
		callbacks = append(callbacks, kind)
		switch kind {
		case "prepare":
			tools := []any{New("type", "function", "function", New("name", "view_image"))}
			if len(requests) > 0 {
				tools = append(tools, New("type", "function", "function", New("name", "revealed_tool")))
			}
			return New("request", New("messages", event.Get("messages"), "tools", tools)), nil
		case "turn":
			if len(requests) == 1 && len(arr(event.Get("calls"))) != 1 {
				t.Error("A provider batch escaped single tool admission")
			}
		case "call-ids":
			return New("calls", event.Get("calls")), nil
		case "tool":
			if obj(event.Get("args")).Get("path") != "image.png" || obj(event.Get("call")).Get("id") != "call-one" {
				t.Error("tool arguments or identity lost")
			}
			return New("result", New("text", "Loaded", "observations", []any{observation})), nil
		}
		return New(), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(requests) != 2 {
		t.Fatalf("requests %d", len(requests))
	}
	for index, request := range requests {
		if request.Get("model") != "selected-in-config" || request.Get("parallel_tool_calls") != false || len(arr(request.Get("tools"))) != index+1 {
			t.Fatal("request contract changed", string(j.Encode(request)))
		}
	}
	messages := arr(requests[1].Get("messages"))
	if len(messages) != 4 || obj(messages[2]).Get("tool_call_id") != "call-one" || !j.DeepEqual(messages[3], observation) {
		t.Fatal("paired result/observations lost", string(j.Encode(messages)))
	}
	if strings.Join(callbacks, ",") != "prepare,call-ids,turn,tool,prepare,call-ids,turn" {
		t.Fatal(callbacks)
	}
	last := obj(events[len(events)-1].Get("result"))
	if last.Get("content") != "A red square" || last.Get("stoppedReason") != "done" || num(last.Get("rounds")) != 1 {
		t.Fatal(string(j.Encode(last)))
	}
}

func TestAgentResumesItsSavedRoundThroughTheOwnedRequestTransport(t *testing.T) {
	prior := []any{New("role", "user", "content", "original task"), New("role", "assistant", "content", "previous answer")}
	input := New("messages", prior, "rounds", 2, "maxRounds", 3, "request", New("model", "selected", "contextWindow", 64000))
	requests, tools := 0, 0
	var result *Object
	err := ExecuteAgentWithRequest(t.Context(), input, func(event *Object) error {
		if event.Get("type") == "agent-result" {
			result = obj(event.Get("result"))
		}
		return nil
	}, func(event *Object) (*Object, error) {
		switch event.Get("type") {
		case "prepare":
			if num(event.Get("round")) != float64(requests+2) {
				t.Error("saved round was reset", event.Get("round"))
			}
			return New("request", New("messages", event.Get("messages"))), nil
		case "tool":
			tools++
			return New("result", "accepted tool reply"), nil
		}
		return New(), nil
	}, func(_ context.Context, request *Object, emit Emit, _ Callback) error {
		requests++
		params := obj(request.Get("params"))
		if request.Get("protected") != true || params.Get("model") != "selected" || len(arr(params.Get("messages"))) != 2*requests {
			t.Error("request lost the saved conversation", j.Encode(request))
		}
		delta := New("content", "final answer")
		if requests == 1 {
			delta = New("tool_calls", []any{New("index", 0, "id", "stable-tool", "function", New("name", "read_file", "arguments", `{}`))})
		}
		return emit(New("type", "chunk", "chunk", New("choices", []any{New("delta", delta)})))
	})
	if err != nil || requests != 2 || tools != 1 || result.Get("content") != "final answer" || num(result.Get("rounds")) != 3 {
		t.Fatal("saved-round continuation changed", err, requests, tools, j.Encode(result))
	}
}

func TestAgentToolArgumentsErrorsAndOutputProjection(t *testing.T) {
	for _, arguments := range []string{"", `{"count":"3"}`, "null", "[1,2]", "{broken"} {
		t.Run(arguments, func(t *testing.T) {
			called := false
			message, err := executeAgentTool(New("id", "stable", "name", "fixture", "arguments", arguments), New(), func(event *Object) (*Object, error) { called = true; return New("result", "ok"), nil })
			if err != nil || message.Get("tool_call_id") != "stable" {
				t.Fatal(message, err)
			}
			if arguments == "{broken" {
				if called || !strings.HasPrefix(text(message.Get("content")), "Error: malformed arguments:") {
					t.Fatal(message)
				}
			} else if !called || message.Get("content") != "ok" {
				t.Fatal(message)
			}
		})
	}
	message, err := executeAgentTool(New("id", "stable", "arguments", "{}"), New(), func(*Object) (*Object, error) { return New("error", "backend exploded"), nil })
	if err != nil || message.Get("content") != "Error: backend exploded" {
		t.Fatal(message, err)
	}
	message, err = executeAgentTool(New("id", "stable", "arguments", "{}"), New("resultLimitTemplate", "Size: {{size}}; limit: {{limit}}"), func(*Object) (*Object, error) { return New("result", strings.Repeat("🧀", 32769)), nil })
	if err != nil || message.Get("content") != "Size: 65538; limit: 65536" {
		t.Fatal(message, err)
	}
}
