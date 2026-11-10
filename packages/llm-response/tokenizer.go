package response

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	j "github.com/aristath/go-storage/jsonvalue"
)

// CountTokens measures the actual provider request after templates/normalization.
// Tokenizer outages never become guessed counts or inferred empty contexts.
func CountTokens(ctx context.Context, client, request *Object) (*Object, error) {
	var last error
	for attempt := 0; attempt < 3; attempt++ {
		value, err := Metadata(ctx, "metadata-router-request", New("client", client, "path", "/api/token-count", "body", request.Copy().Merge(New("load_model", true)), "timeoutMs", 35000))
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		if err == nil {
			reply := obj(value)
			data := obj(reply.Get("body"))
			if reply.Get("ok") == true {
				n := num(data.Get("tokens"))
				if !j.SafeInteger(j.Number(data.Get("tokens"))) || n < 0 {
					return nil, errors.New("The model tokenizer returned an invalid token count")
				}
				return data, nil
			}
			message := text(data.Get("error"))
			if message == "" {
				message = "The model tokenizer could not count this request"
			}
			last = errors.New(message)
			status := num(reply.Get("status"))
			if status != 429 && status < 500 || data.Get("code") == "unsupported" {
				return nil, last
			}
		} else {
			last = err
		}
		if attempt < 2 {
			if err := sleepContext(ctx, time.Duration(attempt+1)*250*time.Millisecond); err != nil {
				return nil, err
			}
		}
	}
	return nil, fmt.Errorf("Model tokenizer temporarily unavailable: %w", last)
}

// BudgetRequest retains the output cap and explicit context reserve, using only
// the model's measured prompt size to determine remaining response capacity.
func BudgetRequest(ctx context.Context, client, request *Object, configured any) (*Object, error) {
	measured, err := CountTokens(ctx, client, request)
	if err != nil {
		return nil, err
	}
	window := chatcontext.Window(configured, measured.Get("contextWindow"))
	if window == nil {
		return nil, errors.New("The model tokenizer did not provide a context capacity")
	}
	capacity := num(window)
	available := math.Floor(capacity) - chatcontext.Margin(capacity) - num(measured.Get("tokens"))
	if available < 1 {
		return nil, fmt.Errorf("Model context budget exceeded: %.0f tokenized input tokens leave no response capacity", num(measured.Get("tokens")))
	}
	requested := num(request.Get("max_tokens"))
	if !finite(requested) || requested <= 0 {
		requested = 32768
	}
	request = request.Copy().Merge(New("max_tokens", math.Min(32768, math.Min(math.Floor(requested), available))))
	return request, nil
}
