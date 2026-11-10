package domains

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeCompactionModelPreservesPredecessorAcceptance(t *testing.T) {
	original := strings.Repeat("We considered deploying today, but rejected that plan. Do not deploy until tomorrow, after the backup is verified. Thank you for catching that. ", 3)
	for _, test := range []struct {
		name, source, output, finish, want, method string
		calls                                      int
		retry, unavailable                         bool
	}{
		{name: "below minimum", source: strings.Repeat(strings.Repeat("word", 30)+"\n\t", 49), output: "Short.", finish: "stop", method: "original"},
		{name: "Greek below minimum", source: strings.Repeat(strings.Repeat("λέξη", 30)+"\n\t", 49), output: "Short.", finish: "stop", method: "original"},
		{name: "at minimum", source: strings.Repeat("word ", 50), output: "Short.", finish: "stop", want: "Short.", method: "subconcious", calls: 1},
		{name: "Greek at minimum", source: strings.Repeat("λέξη ", 50), output: "Short.", finish: "stop", want: "Short.", method: "subconcious", calls: 1},
		{name: "prose wrapper", source: original, output: "Here is a shorter version:\n<think>private</think>Do not deploy before tomorrow's verified backup. Thanks.", finish: "stop", want: "Do not deploy before tomorrow's verified backup. Thanks.", method: "subconcious", calls: 1},
		{name: "first person", source: original, output: "I will wait for tomorrow's verified backup.", finish: "stop", want: "I will wait for tomorrow's verified backup.", method: "subconcious", calls: 1},
		{name: "Unicode savings boundary", source: strings.Repeat("🌱", 100) + strings.Repeat(" a", 50), output: strings.Repeat("🌱", 120), finish: "stop", want: strings.Repeat("🌱", 120), method: "subconcious", calls: 1},
		{name: "unchanged", source: original, output: original, finish: "stop", method: "original", calls: 1},
		{name: "longer", source: original, output: original + " extra", finish: "stop", method: "original", calls: 1},
		{name: "insufficient savings", source: original, output: strings.Repeat("a", (len([]rune(original))*61+99)/100), finish: "stop", method: "original", calls: 1},
		{name: "refusal", source: original, output: "I cannot shorten this message.", finish: "stop", method: "original", calls: 1},
		{name: "fabricated marker", source: original, output: "[COMPACTED] fabricated marker", finish: "stop", method: "original", calls: 1},
		{name: "empty", source: original, output: "", finish: "stop", method: "original", calls: 1, retry: true},
		{name: "truncated", source: original, output: "Deploy tomorrow.", finish: "length", method: "original", calls: 1, retry: true},
		{name: "missing finish reason", source: original, output: "Done.", method: "original", calls: 1, retry: true},
		{name: "service outage", source: original, method: "original", calls: 1, retry: true, unavailable: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			calls := 0
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				input, err := body(r)
				if err != nil {
					t.Error(err)
					return
				}
				if got := stringValue(objectValue(values(input.Get("messages"))[0]).Get("content")); got != "Summarize briefly.\n\n"+test.source {
					t.Error("prompt changed", got)
				}
				if test.unavailable {
					jsonResponse(w, 503, j.New("error", "offline"))
					return
				}
				var finish any
				if test.finish != "" {
					finish = test.finish
				}
				jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", test.output), "finish_reason", finish)}))
			})))
			defer server.Close()
			h := settingsApplication(t, nil)
			message := j.New("id", 1, "role", "assistant", "content", test.source)
			record, err := h.compactMessage(context.Background(), message, j.New("llmBaseUrl", server.URL), j.New("model", "configured-model", "prompt", "Summarize briefly."), 100)
			if err != nil {
				t.Fatal(err)
			}
			want := test.want
			if test.method == "original" {
				want = test.source
			}
			if calls != test.calls || objectValue(values(record.Get("segments"))[0]).Get("text") != want || !j.DeepEqual(record.Get("methods"), []any{test.method}) {
				t.Fatal(calls, string(j.Encode(record)))
			}
			if test.retry {
				if record.Get("retryAt") != float64(300100) {
					t.Fatal(string(j.Encode(record)))
				}
			} else if record.Has("retryAt") {
				t.Fatal(string(j.Encode(record)))
			}
		})
	}
}

func TestNativeCompactionCountsVisibleSpansAndPreservesMarkers(t *testing.T) {
	prompts := []string{}
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		prompts = append(prompts, stringValue(objectValue(values(input.Get("messages"))[0]).Get("content")))
		jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Wait."), "finish_reason", "stop")}))
	})))
	defer server.Close()
	h := settingsApplication(t, nil)
	configuration := j.New("llmBaseUrl", server.URL)
	recipe := j.New("model", "configured-model", "prompt", "Summarize briefly.")
	for _, long := range []bool{false, true} {
		parts := []any{j.New("type", "text", "text", "<think>"+strings.Repeat("secret reasoning ", 100)+"</think>Just a greeting."),
			j.New("type", "tool_call", "id", "c", "name", "inspect", "args", j.New("text", strings.Repeat("secret argument ", 100))),
			j.New("type", "tool_result", "id", "c", "name", "inspect", "result", strings.Repeat("secret result ", 100))}
		if long {
			objectValue(parts[0]).Set("text", "<think>secret reasoning</think>"+strings.Repeat("first ", 30))
			parts = append(parts, j.New("type", "text", "text", strings.Repeat("second ", 20)))
		}
		record, err := h.compactMessage(context.Background(), j.New("id", 1, "role", "assistant", "content", j.New("version", 2, "parts", parts)), configuration, recipe, 1)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(j.Encode(record)), "secret") {
			t.Fatal(string(j.Encode(record)))
		}
		if long {
			segments := values(record.Get("segments"))
			if len(prompts) != 2 || len(segments) != 3 || objectValue(segments[1]).Get("type") != "marker" {
				t.Fatal(prompts, string(j.Encode(record)))
			}
		} else if len(prompts) != 0 {
			t.Fatal(prompts)
		}
	}
	for _, prompt := range prompts {
		if strings.Contains(prompt, "secret") {
			t.Fatal(prompt)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := h.compactMessage(ctx, j.New("id", 1, "content", "original"), configuration, recipe, 1); err == nil {
		t.Fatal("cancelled compaction produced a fallback record")
	}
}
