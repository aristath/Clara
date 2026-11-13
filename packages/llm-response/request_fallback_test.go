package response

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeSystemRoleFallbackKeepsInputOrderingAndOnlyRetriesBeforeOutput(t *testing.T) {
	const rejected = "System message must be at the beginning."
	for _, row := range []struct {
		name, message                 string
		status, requests, invocations int
		always, output, authority     bool
	}{
		{name: "leading-system", message: rejected, status: 400, requests: 2, invocations: 1},
		{name: "start-of-conversation", message: "System messages are only supported at the start of the conversation", status: 400, requests: 2, invocations: 1},
		{name: "unexpected-role", message: "Unexpected message role: system", status: 400, requests: 2, invocations: 1},
		{name: "alternation", message: "Conversation roles must alternate user/assistant/user/assistant/…", status: 400, requests: 2, invocations: 1},
		{name: "no-query", message: "No user query found in messages.", status: 400, requests: 2, invocations: 1},
		{name: "unrelated", message: "Invalid tool arguments", status: 400, requests: 1, invocations: 1},
		{name: "image-error", message: "System message cannot contain images.", status: 400, requests: 1, invocations: 1},
		{name: "rate-limit", message: rejected, status: 429, requests: 1, invocations: 1},
		{name: "failed-fallback", message: rejected, status: 400, requests: 2, invocations: 1, always: true},
		{name: "accepted-output", message: rejected, status: 400, requests: 1, invocations: 1, output: true},
		{name: "context-authority", message: rejected, status: 400, requests: 1, invocations: 1, authority: true},
		{name: "next-logical-call", message: rejected, status: 400, requests: 3, invocations: 2},
	} {
		t.Run(row.name, func(t *testing.T) {
			var calls atomic.Int32
			var mu sync.Mutex
			var wireRequests []*Object
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				data, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
					return
				}
				value, err := j.Decode(data)
				if err != nil {
					t.Error(err)
					return
				}
				mu.Lock()
				wireRequests = append(wireRequests, obj(value))
				mu.Unlock()
				call := calls.Add(1)
				chunk := New("choices", []any{New("index", 0, "delta", New("content", "A thought"))})
				if row.output {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintf(w, "data: %s\n\ndata: %s\n\n", j.Encode(chunk), j.Encode(New("error", New("message", row.message, "status", row.status))))
				} else if call == 1 || row.always {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(row.status)
					_, _ = w.Write(j.Encode(New("error", New("message", row.message))))
				} else {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(chunk))
				}
			})))
			defer provider.Close()
			messages := []any{New("role", "system", "content", "SOUL"), New("role", "user", "content", "Pasta"), New("role", "system", "name", "recalled_memory", "content", "A saved recollection"), New("role", "assistant", "content", nil, "tool_calls", []any{New("id", "a", "type", "function", "function", New("name", "inspect", "arguments", "{}"))}), New("role", "tool", "tool_call_id", "a", "content", "Result"), New("role", "system", "name", "clara_control", "content", "Time for your own thoughts")}
			input := inputRequest(provider.URL, true)
			params := obj(input.Get("params"))
			params.Set("messages", messages)
			if row.authority {
				params.Set("chat_template_kwargs", New("clara_context_authoritative", true))
			}
			obj(input.Get("options")).Merge(New("loopGuard", false, "rateLimit", New("maxRetries", 0), "onRequest", true))
			before := js(input)
			var snapshots []any
			output := 0
			var failure error
			for range row.invocations {
				failure = Execute(t.Context(), input, func(event *Object) error {
					if event.Get("type") == "chunk" {
						output++
					}
					return nil
				}, func(event *Object) (*Object, error) {
					obj(event.Get("request")).Set("max_tokens", 19)
					snapshots = append(snapshots, j.Clone(event.Get("request")))
					return New(), nil
				})
			}
			shouldFail := row.requests == 1 || row.always
			if calls.Load() != int32(row.requests) || (failure != nil) != shouldFail || before != js(input) {
				t.Fatal("Fallback changed input or its retry boundary", row.requests, calls.Load(), failure)
			}
			wantOutput := row.invocations
			if shouldFail && !row.output {
				wantOutput = 0
			}
			if output != wantOutput {
				t.Fatal("Fallback replayed or lost output", output, wantOutput)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(snapshots) != len(wireRequests) {
				t.Fatal("Actual request snapshots lost a submission")
			}
			for index, wire := range wireRequests {
				if !j.DeepEqual(snapshots[index], wire) || num(wire.Get("max_tokens")) != 19 {
					t.Fatal("Captured request differed from actual provider input", index, js(wire))
				}
			}
			if !j.DeepEqual(wireRequests[0].Get("messages"), messages) {
				t.Fatal("Original request was preemptively rewritten")
			}
			if row.requests > 1 {
				fallback := arr(wireRequests[1].Get("messages"))
				roles := []string{}
				for _, entry := range fallback {
					roles = append(roles, text(obj(entry).Get("role")))
				}
				if strings.Join(roles, ",") != "system,user,user,assistant,tool,user" || !strings.Contains(text(obj(fallback[2]).Get("content")), "not spoken by the user") || obj(fallback[5]).Get("name") != "clara_control" || !j.DeepEqual(fallback[3], messages[3]) || !j.DeepEqual(fallback[4], messages[4]) {
					t.Fatal("Fallback lost runtime provenance or tool ordering", js(fallback))
				}
			}
			if row.invocations == 2 && !j.DeepEqual(wireRequests[2].Get("messages"), messages) {
				t.Fatal("A role rejection leaked into the next logical call")
			}
		})
	}
}
