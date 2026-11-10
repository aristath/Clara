package response

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestForegroundTurnCapturedOutputsAndEventOrder(t *testing.T) {
	data, err := os.ReadFile("testdata/chat-turns.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for index, raw := range arr(decoded) {
		t.Run(strconv.Itoa(index), func(t *testing.T) {
			fixture := obj(raw)
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				for _, chunk := range arr(fixture.Get("chunks")) {
					fmt.Fprintf(w, "data: %s\n\n", j.Encode(chunk))
				}
				fmt.Fprint(w, "data: [DONE]\n\n")
			})))
			defer provider.Close()
			value := obj(fixture.Get("value"))
			var result *Object
			var textOut strings.Builder
			activities := []any{}
			err := ExecuteTurn(context.Background(), New("client", New("baseURL", provider.URL), "request", New("model", "fixture", "messages", []any{}, "tools", []any{}), "requestIndex", 1, "tokenSeq", 0), func(event *Object) error {
				if event.Get("type") == "turn-result" {
					result = obj(event.Get("result"))
					return nil
				}
				part := obj(event.Get("event"))
				if part.Get("kind") == "text" {
					textOut.WriteString(text(part.Get("text")))
				}
				if part.Get("kind") == "activity" {
					activities = append(activities, []any{part.Get("name"), part.Get("data")})
				}
				return nil
			}, func(event *Object) (*Object, error) {
				if event.Get("type") == "xml-ids" {
					calls := arr(event.Get("calls"))
					ids := arr(obj(value.Get("result")).Get("toolCalls"))
					for i, call := range calls {
						obj(call).Set("id", obj(ids[i]).Get("id"))
					}
					return New("calls", calls), nil
				}
				return New(), nil
			})
			if err != nil || !j.DeepEqual(wire(result), value.Get("result")) || textOut.String() != value.Get("text") {
				t.Fatalf("result=%s want=%s text=%q err=%v", js(result), js(value.Get("result")), textOut.String(), err)
			}
			want := []any{}
			for _, raw := range arr(value.Get("activity")) {
				entry := arr(raw)
				want = append(want, entry[1:])
			}
			if !j.DeepEqual(wire(activities), want) {
				t.Fatalf("activity=%s want=%s", js(activities), js(want))
			}
		})
	}
}

func TestRetryAdmissionPrecedesBudgetAndSnapshot(t *testing.T) {
	requests, snapshots, checks := 0, 0, 0
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(New("choices", []any{New("delta", New("reasoning_content", strings.Repeat("repeat-", 30)))})))
	})))
	defer provider.Close()
	var current, result *Object
	err := ExecuteTurn(context.Background(), New("client", New("baseURL", provider.URL), "request", New("model", "configured", "contextWindow", 8192, "messages", []any{}, "tools", []any{}), "requestIndex", 1), func(event *Object) error {
		if event.Get("type") == "turn-result" {
			result = obj(event.Get("result"))
		}
		return nil
	}, func(event *Object) (*Object, error) {
		switch event.Get("type") {
		case "request":
			current = obj(event.Get("request"))
			snapshots++
		case "loop":
			// New input supersedes this attempt; even its now-oversized body must
			// not fail budgeting or replace the last actually sent snapshot.
			current.Set("messages", []any{New("role", "user", "content", strings.Repeat("large ", 10000))})
		case "request-check":
			checks++
			return New("superseded", true), nil
		}
		return New(), nil
	})
	if err != nil || requests != 1 || snapshots != 1 || checks != 1 || result.Get("assistantContent") != "" || result.Get("emittedContent") != "" {
		t.Fatal(err, requests, snapshots, checks, js(result))
	}
}

func TestForegroundChannelsProtocolRecoveryAndUsage(t *testing.T) {
	call := `<tool_call><function=read_file>{"path":"/tmp/a"}</function></tool_call>`
	runtime := "<clara_runtime>" + call + "</clara_runtime>"
	chunk := func(delta *Object) any { return New("choices", []any{New("delta", delta)}) }
	characters := func(s string) []any {
		out := []any{}
		for _, r := range s {
			out = append(out, chunk(New("content", string(r))))
		}
		return out
	}
	type turnCase struct {
		name             string
		chunks           []any
		failure, content string
		calls            int
		usage            bool
	}
	tests := []turnCase{
		{"malformed-call-siblings", []any{chunk(New("tool_calls", []any{nil, "broken", New("index", 0, "id", "valid", "function", New("name", "read_file", "arguments", `{"path":"/tmp/a"}`))}))}, "", "", 1, false},
		{"numeric-content", []any{chunk(New("content", 3))}, "", "3", 0, false},
		{"thinking", []any{chunk(New("thinking", "ponder")), chunk(New("content", "answer"))}, "", "<think>ponder</think>answer", 0, false},
		{"reasoning-only", []any{chunk(New("reasoning", "still planning"))}, "", "<think>still planning</think>", 0, false},
		{"runtime-echo", characters(runtime + "My review is intact."), "", "My review is intact.", 0, false},
		{"error-xml", nil, "Provider parser failed: " + call, "", 1, false},
		{"error-literal", nil, "Provider example: `" + call + "`", "", 0, false},
		{"usage", []any{chunk(New("content", "ok")), New("choices", []any{}, "usage", New("prompt_tokens", 17, "completion_tokens", 2, "total_tokens", 19))}, "", "ok", 0, true},
	}
	for _, wrapper := range []string{"`", "'", "```xml\n"} {
		end := wrapper
		if strings.HasPrefix(wrapper, "```") {
			end = "\n```"
		}
		value := wrapper + runtime + end + "\nMy review is intact."
		tests = append(tests, turnCase{"literal-" + wrapper, characters(value), "", value, 0, false})
	}
	for _, arguments := range []string{`{"command":"unfinished`, `{"command":"date"}`} {
		tests = append(tests, turnCase{"interrupted-" + arguments, []any{chunk(New("tool_calls", []any{New("index", 0, "id", "partial", "function", New("name", "run_shell", "arguments", arguments))}))}, "Connection terminated during tool-call streaming", "", 0, false})
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				for _, part := range test.chunks {
					fmt.Fprintf(w, "data: %s\n\n", j.Encode(part))
				}
				if test.failure != "" {
					fmt.Fprintf(w, "data: %s\n\n", j.Encode(New("error", New("message", test.failure))))
				} else {
					fmt.Fprint(w, "data: [DONE]\n\n")
				}
			})))
			defer provider.Close()
			var result, usage *Object
			prose := ""
			err := ExecuteTurn(context.Background(), New("client", New("baseURL", provider.URL), "request", New("model", "configured", "messages", []any{}, "tools", []any{}, "contextWindow", 64000), "requestIndex", 1), func(event *Object) error {
				if event.Get("type") == "turn-result" {
					result = obj(event.Get("result"))
				}
				part := obj(event.Get("event"))
				if part.Get("kind") == "text" {
					prose += text(part.Get("text"))
				}
				if part.Get("kind") == "usage" {
					usage = obj(part.Get("usage"))
				}
				return nil
			}, func(event *Object) (*Object, error) {
				if event.Get("type") == "xml-ids" {
					calls := arr(event.Get("calls"))
					for i, call := range calls {
						obj(call).Set("id", fmt.Sprintf("opaque-%d", i))
					}
					return New("calls", calls), nil
				}
				return New(), nil
			})
			if test.failure != "" && test.calls == 0 {
				if err == nil || !strings.Contains(err.Error(), test.failure) || result != nil {
					t.Fatal(err, js(result))
				}
				return
			}
			if err != nil || result.Get("assistantContent") != test.content || result.Get("emittedContent") != test.content || prose != test.content || len(arr(result.Get("toolCalls"))) != test.calls {
				t.Fatal(err, prose, js(result))
			}
			if test.calls > 0 && obj(obj(arr(result.Get("toolCalls"))[0]).Get("function")).Get("arguments") != `{"path":"/tmp/a"}` {
				t.Fatal(js(result))
			}
			if test.usage {
				if num(result.Get("lastUsageTokens")) != 19 || !j.DeepEqual(wire(usage), New("model", "configured", "requestIndex", 1, "promptTokens", 17, "completionTokens", 2, "totalTokens", 19)) {
					t.Fatal(js(result), js(usage))
				}
			}
		})
	}
}

func TestFailedRollbackCannotRepublishDiscardedProse(t *testing.T) {
	requests := 0
	provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		w.Header().Set("Content-Type", "text/event-stream")
		for _, delta := range []*Object{New("content", "FAILED RESPONSE"), New("reasoning_content", strings.Repeat("repeat-", 30))} {
			fmt.Fprintf(w, "data: %s\n\n", j.Encode(New("choices", []any{New("delta", delta)})))
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	})))
	defer provider.Close()
	prose, completed := "", false
	err := ExecuteTurn(context.Background(), New("client", New("baseURL", provider.URL), "request", New("model", "configured", "messages", []any{}, "tools", []any{})), func(event *Object) error {
		if event.Get("type") == "turn-result" {
			completed = true
		}
		part := obj(event.Get("event"))
		if part.Get("kind") == "text" {
			prose += text(part.Get("text"))
		}
		return nil
	}, func(event *Object) (*Object, error) {
		if event.Get("type") == "loop" {
			return nil, fmt.Errorf("disk write failed")
		}
		return New(), nil
	})
	if err == nil || err.Error() != "disk write failed" || prose != "FAILED RESPONSE" || completed || requests != 1 {
		t.Fatal(err, prose, completed, requests)
	}
}
