package domains

import (
	"context"
	"errors"
	"sync"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) audioTranscriptionStatus(ctx context.Context, user string) any {
	value, err := h.audioCall(ctx, user, j.New("op", "recognition-status"))
	if err != nil {
		return j.New("ok", false, "reason", err.Error())
	}
	return value
}

func (h *Handler) health(ctx context.Context, user string) (any, error) {
	settings := h.setting(user, "load", nil)
	if settings.Has("error") {
		return nil, errors.New(stringValue(settings.Get("error")))
	}
	config := objectValue(settings.Get("result"))
	var llm, audio any
	var pending sync.WaitGroup
	pending.Add(2)
	go func() {
		defer pending.Done()
		var err error
		llm, err = response.Metadata(ctx, "metadata-health", j.New("client", j.New("baseURL", config.Get("llmBaseUrl"), "apiKey", config.Get("llmApiKey"), "priority", "normal"), "timeoutMs", 2000))
		if err != nil {
			llm = j.New("ok", false, "error", err.Error())
		}
	}()
	go func() { defer pending.Done(); audio = h.audioTranscriptionStatus(ctx, user) }()
	pending.Wait()
	return j.New("llm", llm, "audioTranscription", audio), nil
}
