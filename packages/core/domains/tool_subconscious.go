package domains

import (
	"context"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginSubconsciousTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "subconscious-prepare")
	prompt, err := h.toolString(objectValue(q.Get("args")), "prompt", true)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	loaded := h.setting(user, "load", nil)
	q.Set("observation", h.settings.Checkpoint())
	if loaded.Get("error") != nil {
		return h.waitRequestTool(ctx, q, loaded)
	}
	connection := response.SubconsciousConnection(objectValue(loaded.Get("result")))
	client := response.ModelConnection(connection.Get("baseUrl"), connection.Get("apiKey"), "background")
	client.Set("idleTimeoutMs", float64(0))
	params := response.SubconsciousRequest(j.New("prompt", prompt, "temperature", float64(0), "thinking", false, "max_tokens", float64(512)))
	q.Del("stage")
	q.Set("effect", j.New("kind", "subconscious-completion", "client", client, "params", params, "options", j.New("maxRetries", float64(0))))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func subconsciousToolResult(outcome *j.Object) *j.Object {
	if outcome.Get("error") != nil {
		if truthy(outcome.Get("status")) {
			return j.New("error", response.SubconsciousHTTPError(outcome.Get("status"), outcome.Get("body")))
		}
		return outcome.Copy()
	}
	raw := objectValue(outcome.Get("result"))
	data, err := response.SubconsciousResponse(objectValue(raw.Get("completion")), nil, raw.Get("elapsed_ms"))
	if err != nil {
		return fileReply(nil, err)
	}
	return j.New("result", j.New("ok", true, "text", "Identity reference selection completed.", "data", data))
}
