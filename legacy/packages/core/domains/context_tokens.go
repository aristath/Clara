package domains

import (
	"context"
	chatcontext "github.com/aristath/go-chat-context"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
	"path/filepath"
)

// The cache lasts one preparation/selection and only reuses identical provider
// requests. It cannot survive model/template/settings changes between turns.
func (h *Handler) contextTokenCounter(ctx context.Context, input *j.Object) chatcontext.TokenCounter {
	setting := objectValue(input.Get("settings"))
	base := objectValue(objectValue(input.Get("frame")).Get("tokenRequest")).Copy()
	if override := objectValue(input.Get("tokenRequest")); override != nil {
		base.Merge(override)
	}
	if !base.Has("model") {
		base.Set("model", setting.Get("defaultModel"))
	}
	client := objectValue(input.Get("tokenClient"))
	if client == nil {
		client = response.ModelConnection(setting.Get("llmBaseUrl"), setting.Get("llmApiKey"), "normal")
	}
	base.Set("contextAuthoritative", true)
	cache := map[string]float64{}
	return func(messages, tools []any) (float64, error) {
		request, err := response.BuildModelRequest(base.Copy().Merge(j.New("messages", messages, "tools", tools)), false, filepath.Join(h.root, "model-templates"))
		if err != nil {
			return 0, err
		}
		request = response.NormalizeRequest(request)
		key := string(j.Encode(request))
		if n, ok := cache[key]; ok {
			return n, nil
		}
		measured, err := response.CountTokens(ctx, client, request)
		if err != nil {
			return 0, err
		}
		n := contextNumber(measured.Get("tokens"))
		cache[key] = n
		return n, nil
	}
}
