package domains

import (
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) toolResultText(value any) (string, error) {
	if text, ok := value.(string); ok {
		return text, nil
	}
	result := objectValue(value)
	parts := []string{}
	if text := stringValue(result.Get("text")); text != "" {
		parts = append(parts, text)
	}
	for _, field := range []string{"data", "artifacts"} {
		value := result.Get(field)
		if field == "data" && len(objectValue(value).Keys()) == 0 || field == "artifacts" && len(arrayValue(value)) == 0 {
			continue
		}
		header, err := h.llmString("tool_results."+field+"_header", nil)
		if err != nil {
			return "", err
		}
		parts = append(parts, header+"\n"+string(j.Encode(value)))
	}
	return strings.Join(parts, "\n"), nil
}

func (h *Handler) limitToolResult(input *j.Object) *j.Object {
	text := stringValue(input.Get("result"))
	length := len(j.CodeUnits(text))
	limit, _ := input.Get("limit").(float64)
	if float64(length) <= limit {
		return j.New("result", text)
	}
	text, err := h.llmString("tool_results.omitted_too_large", map[string]any{"size": length, "limit": input.Get("limit")})
	if err != nil {
		return j.New("error", err.Error())
	}
	return j.New("result", text)
}
