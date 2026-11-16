package chatcontext

import (
	"strings"
	"testing"
)

func TestContextEstimatesKeepNativeReasoningSchemasDenseTextAndCapacity(t *testing.T) {
	messages := []any{New("role", "user", "content", "hello"), New("role", "assistant", "content", []any{New("type", "text", "text", "world!")})}
	if Estimate(messages, nil, "messages") != 20 {
		t.Fatal("plain/multipart text accounting changed")
	}
	tool := []any{New("type", "function", "function", New("name", "lookup", "description", strings.Repeat("x", 350), "parameters", New("type", "object")))}
	if Estimate(messages, tool, "request") <= Estimate(messages, nil, "messages") {
		t.Fatal("tool schema disappeared from budget")
	}
	reasoning := strings.Repeat("An open question about tomorrow. ", 100)
	for _, mode := range []string{"messages", "request", "safety"} {
		if Estimate([]any{New("role", "assistant", "content", "", "reasoning", reasoning)}, nil, mode) != Estimate([]any{New("role", "assistant", "content", reasoning)}, nil, mode) {
			t.Fatal("native reasoning skipped estimator", mode)
		}
	}
	if Estimate([]any{New("role", "user", "content", strings.Repeat("α", 100))}, nil, "messages") <= Estimate([]any{New("role", "user", "content", strings.Repeat("a", 100))}, nil, "messages") {
		t.Fatal("Unicode lost conservative planning cost")
	}
	for kind, minimum := range map[string]float64{"image_url": 8000, "video_url": 32000} {
		if Estimate([]any{New("role", "user", "content", []any{New("type", kind, kind, New("url", "http://example.invalid/media"))})}, nil, "messages") < minimum {
			t.Fatal("media cost disappeared", kind)
		}
	}
	for _, text := range []string{strings.Repeat("!@#$%^&*()[]{}<>?/\\|;:", 20), strings.Repeat("abc123_def Q7z9p2 0xdeadbeef", 20), strings.Repeat("alpha α🙂漢", 50)} {
		if Estimate([]any{New("role", "user", "content", text)}, nil, "safety") < float64(len(text)) {
			t.Fatal("dense text escaped byte-fallback bound")
		}
	}
	messages = []any{New("role", "user", "content", strings.Repeat("ordinary prose ", 1000))}
	if Estimate(messages, nil, "safety") <= Estimate(messages, nil, "request") {
		t.Fatal("dispatch bound became planning estimate")
	}
	for _, sample := range []struct {
		configured, discovered any
		want                   float64
	}{{0, 262144, 262144}, {100000, 262144, 100000}, {300000, 262144, 262144}, {100000, nil, 100000}} {
		if Window(sample.configured, sample.discovered) != sample.want {
			t.Fatal("capacity precedence changed", sample)
		}
	}
	if PlanningWindow(4096, 8192) != 4096 || PlanningWindow(0, nil) != 16384 {
		t.Fatal("unknown planning window fallback changed")
	}
	for _, message := range []string{"maximum context length is 8192 tokens", "context_length_exceeded", "prompt is too long for this model", "input length exceeds the context window"} {
		if !ContextSizeError(message) {
			t.Fatal("overflow unrecognized", message)
		}
	}
	for _, message := range []string{"context deadline exceeded", "context canceled", "failed to fetch context metadata"} {
		if ContextSizeError(message) {
			t.Fatal("unrelated context failure classified as overflow", message)
		}
	}
}
