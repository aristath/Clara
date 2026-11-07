package response

import (
	"errors"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

// SubconsciousResponse is shared by native tools and the remaining background
// callers. Physical request lifetime and elapsed time belong to their host.
func SubconsciousResponse(data, options *Object, elapsed any) (*Object, error) {
	choices := arr(data.Get("choices"))
	var choice *Object
	if len(choices) > 0 {
		choice = obj(choices[0])
	}
	rawMessage := choice.Get("message")
	message := obj(rawMessage)
	content := message.Get("content")
	if !truth(rawMessage) {
		return nil, errors.New("Invalid subconscious model chat-completions response")
	}
	if _, ok := content.(string); content != nil && !ok {
		return nil, errors.New("Invalid subconscious model chat-completions response")
	}
	model := data.Get("model")
	if model == nil {
		model = options.Get("model")
	}
	if model == nil {
		model = "subconcious"
	}
	if content == nil {
		content = ""
	}
	result := New("model", model, "output", content, "finish_reason", choice.Get("finish_reason"), "elapsed_ms", elapsed)
	reasoning := message.Get("reasoning_content")
	if reasoning == nil {
		reasoning = message.Get("reasoning")
	}
	if _, ok := reasoning.(string); ok {
		result.Set("reasoning", reasoning)
	}
	if truth(data.Get("usage")) {
		result.Set("usage", data.Get("usage"))
	}
	return result, nil
}

func SubconsciousHTTPError(status, body any) string {
	return fmt.Sprintf("subconscious model router HTTP %s: %s", j.String(status), j.SliceUTF16(text(body), 0, 500))
}
