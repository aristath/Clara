package response

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestChatContinuationRecoveryAndAcceptedToolIdentity(t *testing.T) {
	for _, mode := range []string{"silent", "tool-silent", "context", "guard", "lost-result"} {
		t.Run(mode, func(t *testing.T) {
			requests := []*Object{}
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				request, parseErr := j.Decode(body)
				if err == nil {
					err = parseErr
				}
				if err != nil {
					t.Error(err)
					return
				}
				requests = append(requests, obj(request))
				n := len(requests)
				if mode == "context" && n == 1 {
					w.WriteHeader(400)
					fmt.Fprint(w, `{"error":{"message":"maximum context length exceeded"}}`)
					return
				}
				delta := New("content", "Done")
				if (mode == "silent" && n == 1) || (mode == "tool-silent" && n == 2) {
					delta = New("reasoning_content", "Private planning")
				}
				if (mode == "tool-silent" || mode == "lost-result") && n == 1 {
					delta = New("tool_calls", []any{New("index", 0, "id", "accepted-id", "function", New("name", "fixture", "arguments", "{}"))})
				}
				if mode == "guard" {
					delta = New("content", "I'll read the file")
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(New("choices", []any{New("delta", delta)})))
			})))
			defer provider.Close()
			input := New("client", New("baseURL", provider.URL, "apiKey", "fixture"), "contextFormats", New("FORMAT_MISSING_RESPONSE", "Your previous attempt ended without a visible response. Provide the final answer.", "FORMAT_POST_TURN_GUARD", "Perform the action or explain the limitation: {{DATA}}"), "modelWindow", 64000, "requiresAnswer", true, "request", New("model", "configured-model"), "toolIntentGuard", New("enabled", mode == "guard"))
			messages := []any{New("role", "user", "content", "Hello")}
			windows := []float64{}
			toolCalls, errors := 0, ""
			var result *Object
			err := ExecuteChat(context.Background(), input, func(event *Object) error {
				if event.Get("type") == "chat-result" {
					result = obj(event.Get("result"))
				}
				return nil
			}, func(event *Object) (*Object, error) {
				if event.Get("type") == "request" {
					return New("request", event.Get("request")), nil
				}
				if event.Get("type") != "chat-callback" {
					return New(), nil
				}
				data := obj(event.Get("data"))
				switch event.Get("name") {
				case "state":
					return New("thoughtActive", true), nil
				case "prepare":
					windows = append(windows, num(data.Get("contextWindow")))
					return New("request", New("messages", messages), "tools", []any{}, "refreshedTools", []any{}), nil
				case "append":
					messages = append(messages, data.Get("message"))
				case "tools":
					toolCalls++
					if mode == "lost-result" {
						return nil, fmt.Errorf("accepted result publication interrupted")
					}
					if obj(arr(data.Get("toolCalls"))[0]).Get("id") != "accepted-id" {
						t.Error("accepted call identity lost")
					}
					messages = append(messages, New("role", "tool", "tool_call_id", "accepted-id", "content", "Accepted"))
				}
				return New(), nil
			})
			if err != nil {
				errors = err.Error()
			}
			if mode == "lost-result" {
				if toolCalls != 1 || len(requests) != 1 || !strings.Contains(errors, "publication interrupted") {
					t.Fatal(toolCalls, len(requests), err)
				}
				return
			}
			if err != nil || result == nil {
				t.Fatal(err, result)
			}
			if mode == "guard" {
				if len(requests) != 3 || !strings.Contains(text(result.Get("error")), "2 correction attempts") {
					t.Fatal(len(requests), result)
				}
				return
			}
			if text(result.Get("error")) != "" {
				t.Fatal(result)
			}
			if mode == "context" {
				if len(windows) != 2 || windows[0] != 64000 || windows[1] != 32000 {
					t.Fatal(windows)
				}
				return
			}
			last := requests[len(requests)-1]
			if obj(last.Get("chat_template_kwargs")).Get("enable_thinking") != false || !strings.Contains(js(last.Get("messages")), "without a visible response") {
				t.Fatal(js(last))
			}
			if mode == "tool-silent" && (toolCalls != 1 || len(requests) != 3 || !strings.Contains(js(last.Get("messages")), "accepted-id")) {
				t.Fatal(toolCalls, len(requests), js(last))
			}
		})
	}
}

func TestChatIterationLimitDoesNotDrainAnotherSteer(t *testing.T) {
	steps, preparations := 0, 0
	var result *Object
	err := ExecuteChat(context.Background(), New("toolIntentGuard", New("enabled", false)), func(event *Object) error {
		if event.Get("type") == "chat-result" {
			result = obj(event.Get("result"))
		}
		return nil
	}, func(event *Object) (*Object, error) {
		switch event.Get("name") {
		case "step":
			steps++
		case "prepare":
			preparations++
			return New("tools", []any{}, "refreshedTools", []any{New("name", "newly-connected")}), nil
		}
		return New(), nil
	})
	if err != nil || steps != 100 || preparations != 100 || !strings.Contains(text(result.Get("error")), "100 iterations") {
		t.Fatal(err, steps, preparations, result)
	}
}

func TestChatRebudgetsChangedToolDefinitionsBeforeInference(t *testing.T) {
	requests := []*Object{}
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		value, parseErr := j.Decode(data)
		if err != nil || parseErr != nil {
			t.Error(err, parseErr)
			return
		}
		requests = append(requests, obj(value))
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Done\"}}]}\n\ndata: [DONE]\n\n")
	})))
	defer provider.Close()
	initial := []any{New("type", "function", "function", New("name", "tools_list", "parameters", New("type", "object")))}
	connected := append(append([]any{}, initial...), New("type", "function", "function", New("name", "mcp__search__web_search", "parameters", New("type", "object"))))
	preparations := 0
	err := ExecuteChat(context.Background(), New("client", New("baseURL", provider.URL, "apiKey", "fixture"), "contextFormats", New("FORMAT_MISSING_RESPONSE", "Your previous attempt ended without a visible response. Provide the final answer.", "FORMAT_POST_TURN_GUARD", "Perform the action or explain the limitation: {{DATA}}"), "modelWindow", 64000, "requiresAnswer", true, "request", New("model", "configured-model")),
		func(*Object) error { return nil }, func(event *Object) (*Object, error) {
			if event.Get("type") == "chat-callback" && event.Get("name") == "prepare" {
				preparations++
				tools := connected
				if preparations == 1 {
					tools = initial
				}
				return New("request", New("messages", []any{New("role", "user", "content", "Search")}), "tools", tools, "refreshedTools", connected), nil
			}
			return New(), nil
		})
	if err != nil || preparations != 2 || len(requests) != 1 || !j.DeepEqual(requests[0].Get("tools"), connected) {
		t.Fatal("a changing tool surface reached inference before another budget pass", err, preparations, requests)
	}
}
