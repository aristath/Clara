package response

import (
	"context"
	"strings"
	"time"
)

// ExecuteCompletion gives non-streaming callers the protected streaming path.
// Repetition retries discard the failed attempt before assembling its result.
func ExecuteCompletion(ctx context.Context, input *Object, emit Emit, callback Callback) error {
	params := CompletionRequest(obj(input.Get("params"))).Merge(New("stream", true))
	options := obj(input.Get("options")).Copy().Merge(New("onLoopDetected", true))
	var content strings.Builder
	err := Execute(ctx, input.Copy().Merge(New("params", params, "protected", true, "options", options)), func(event *Object) error {
		if event.Get("type") != "chunk" {
			return emit(event)
		}
		for _, choice := range arr(obj(event.Get("chunk")).Get("choices")) {
			content.WriteString(text(obj(obj(choice).Get("delta")).Get("content")))
		}
		return nil
	}, func(event *Object) (*Object, error) {
		if event.Get("type") == "loop" {
			content.Reset()
			if !truth(obj(input.Get("options")).Get("onLoopDetected")) {
				return New(), nil
			}
		}
		return callback(event)
	})
	if err != nil {
		return err
	}
	return emit(New("type", "result", "result", New("id", "loop-protected", "object", "chat.completion", "created", time.Now().Unix(), "model", params.Get("model"), "choices", []any{New("index", 0, "message", New("role", "assistant", "content", content.String(), "refusal", nil), "finish_reason", "stop", "logprobs", nil)})))
}
