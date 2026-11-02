package chatcontext

import (
	conversations "github.com/aristath/go-conversations"
	"strings"
)

func visibleText(s string) string {
	var out strings.Builder
	for _, v := range conversations.ReasoningSegments(s) {
		p := object(v)
		if p.Get("type") == "MESSAGE" {
			out.WriteString(text(p.Get("body")))
		}
	}
	return out.String()
}
func archived(m *Object) *Object {
	s, ok := m.Get("content").(string)
	if m.Get("role") != "assistant" || !ok {
		return m
	}
	visible := visibleText(s)
	if visible == s {
		return m
	}
	return m.Copy().Merge(New("content", visible))
}
