package response

import (
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestModelRequestKeepsFreshThoughtControlsAndDoesNotSerializeRuntimeObjects(t *testing.T) {
	messages := []any{New("role", "system", "content", "Existing guidance"), New("role", "user", "content", "An earlier question"), New("role", "assistant", "content", "A completed answer.")}
	before := string(j.Encode(messages))
	runtime := New()
	runtime.Set("self", runtime)
	for _, thought := range []bool{false, true} {
		for _, effort := range []string{"", "off", "medium"} {
			input := New("model", "model", "tools", []any{}, "messages", messages, "contextWindow", 8192, "maxTokens", 1, "client", runtime, "newThought", thought, "reasoningEffort", effort)
			request, err := BuildModelRequest(input, false, t.TempDir())
			if err != nil || j.Number(request.Get("max_tokens")) != float64(1) || request.Has("client") || !j.DeepEqual(request.Get("messages"), messages) || string(j.Encode(messages)) != before {
				t.Fatal("request serialization reached runtime or changed history", string(j.Encode(request)), err)
			}
			if thought {
				if request.Get("continue_final_message") != false || request.Get("add_generation_prompt") != true || !j.DeepEqual(request.Get("chat_template_kwargs"), New("enable_thinking", true, "preserve_thinking", true)) {
					t.Fatal("fresh thought controls changed", string(j.Encode(request)))
				}
			} else if request.Has("continue_final_message") || request.Has("add_generation_prompt") {
				t.Fatal("ordinary generation gained continuation flags", string(j.Encode(request)))
			}
			if effort == "medium" && request.Get("reasoning_effort") != effort || effort != "medium" && request.Has("reasoning_effort") {
				t.Fatal("active reasoning effort changed", effort, string(j.Encode(request)))
			}
		}
	}
}

func TestRateLimitRequestSnapshotsMatchEveryActualProviderSubmission(t *testing.T) {
	var mu sync.Mutex
	var sent, snapshots []any
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		body, err := j.Decode(data)
		if err != nil {
			t.Error(err)
			return
		}
		mu.Lock()
		sent = append(sent, body)
		attempt := len(sent)
		mu.Unlock()
		if attempt == 1 {
			w.Header().Set("retry-after-ms", "0")
			w.WriteHeader(429)
			_, _ = io.WriteString(w, `{"error":{"message":"rate limited"}}`)
			return
		}
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	})))
	defer server.Close()
	input := inputRequest(server.URL, true)
	obj(input.Get("options")).Merge(New("loopGuard", false, "onRequest", true))
	params := obj(input.Get("params"))
	params.Set("messages", []any{New("role", "system", "content", "SOUL\nTool instructions\nPresences"), New("role", "user", "content", "[COMPACTED]\nGist"), New("role", "system", "content", "Runtime checkpoint")})
	params.Set("tools", []any{New("type", "function", "function", New("name", "inspect", "parameters", New("type", "object")))})
	before := js(input)
	err := Execute(t.Context(), input, func(*Object) error { return nil }, func(event *Object) (*Object, error) {
		if event.Get("type") == "request" {
			snapshots = append(snapshots, j.Clone(event.Get("request")))
		}
		return New(), nil
	})
	mu.Lock()
	defer mu.Unlock()
	if err != nil || len(sent) != 2 || !j.DeepEqual(snapshots, sent) || js(input) != before {
		t.Fatal("snapshot diverged from normalized retried submission", err, js(sent), js(snapshots))
	}
	if obj(arr(obj(sent[0]).Get("messages"))[0]).Get("content") != "SOUL\nTool instructions\nPresences" || obj(arr(obj(sent[1]).Get("messages"))[2]).Get("content") != "Runtime checkpoint" {
		t.Fatal("retried snapshot lost full ordered instructions")
	}
}

func TestModelVisionAliasesKeepSupportedSizeBoundaries(t *testing.T) {
	for _, row := range []struct {
		id     string
		vision bool
	}{{"qwen3.8-27b", true}, {"qwen35-35b-a3b-q8", true}, {"qwen3.5-35b-a3b-q8", true}, {"qwen36-35b-a3b-q8", true}, {"qwen3.6-35b-a3b-q8", true}, {"qwen36-27b-q4", true}, {"qwen3.6-27b-q8-nonthink", true}, {"qwen36-14b-q8", false}} {
		if got := ModelCapabilities(row.id).Get("multimodal") == true; got != row.vision {
			t.Fatal("model vision alias changed", row.id, got)
		}
	}
}
