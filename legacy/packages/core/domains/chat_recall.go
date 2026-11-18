package domains

import (
	"math"
	"net/http"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The preview uses the same Songya client and content policy as live context.
// Ranking, traversal and result limits belong to Songya, not this endpoint.
func (h *Handler) chatRecallPreview(r *http.Request, user string) (int, any, error) {
	input, err := body(r)
	if err != nil {
		return 0, nil, err
	}
	text, ok := input.Get("text").(string)
	if !ok || j.Trim(text) == "" {
		return 0, nil, failure{400, "Enter a message to test"}
	}
	role := input.Get("role")
	if role == nil {
		role = "user"
	}
	if role != "user" && role != "assistant" {
		return 0, nil, failure{400, "role must be user or assistant"}
	}
	started := time.Now()
	loaded := h.setting(user, "load", nil)
	if loaded.Get("error") != nil {
		return 0, nil, failure{503, stringValue(loaded.Get("error"))}
	}
	settings := objectValue(loaded.Get("result"))
	enabled := objectValue(settings.Get("memoryContext")).Get("enabled") != false
	text = chatcontext.RecallText(j.New("role", role, "content", conversations.NormalizeContent(text)))
	status := "ready"
	switch {
	case !enabled:
		status = "disabled"
	case text == "":
		status = "no_text"
	case chatcontext.IsContinuation(text):
		status = "continuation"
	}
	result := j.New("status", status, "text", text, "role", role, "enabled", enabled)
	candidates := []any{}
	if status == "ready" {
		batches, err := songyaRecall(r.Context(), user, settings, []any{text})
		if err != nil {
			result.Set("status", "unavailable")
			result.Set("diagnostics", []any{err.Error()})
		} else {
			batch := objectValue(batches[0])
			result.Set("status", batch.Get("status"))
			if batch.Get("diagnostics") != nil {
				diagnostics := []any{}
				for _, value := range values(batch.Get("diagnostics")) {
					diagnostic := objectValue(value)
					diagnostics = append(diagnostics, stringValue(diagnostic.Get("path"))+": "+stringValue(diagnostic.Get("message")))
				}
				result.Set("diagnostics", diagnostics)
			}
			for _, value := range values(batch.Get("items")) {
				memory := objectValue(value)
				candidate := j.New("id", memory.Get("id"), "content", memory.Get("content"), "score", memory.Get("score"))
				reason := memory.Get("reason")
				if reason == nil {
					reason = "semantic"
				}
				candidate.Set("reason", reason)
				for _, key := range []string{"origin_id", "depth", "path"} {
					if memory.Has(key) {
						candidate.Set(key, memory.Get(key))
					}
				}
				candidates = append(candidates, candidate)
			}
		}
	}
	result.Set("elapsedMs", math.Round(float64(time.Since(started))/float64(time.Millisecond)))
	result.Set("candidates", candidates)
	return 200, result, nil
}
