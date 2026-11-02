package chatcontext

import (
	"fmt"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"strings"
	"time"
)

func ProjectReference(message, reference *Object) *Object {
	role := message.Get("role")
	if !truth(reference.Get("sessionId")) || !j.SafeInteger(reference.Get("messageId")) || number(reference.Get("messageId")) < 1 || (role != "user" && role != "assistant") {
		return New("tagged", false)
	}
	visible := archived(message)
	content := visible.Get("content")
	s, isText := content.(string)
	if role == "assistant" && len(array(visible.Get("tool_calls"))) == 0 && reasoning(visible) == "" && (visible.Has("content") && content == nil || isText && trim(s) == "") {
		return New("drop", true)
	}
	r := New("tagged", true)
	if visible != message {
		r.Set("content", content)
	}
	return r
}

func NativeReasoning(message *Object) *Object {
	s, ok := message.Get("content").(string)
	if message.Get("role") != "assistant" || !ok {
		return nil
	}
	segments := conversations.ReasoningSegments(s)
	thoughts, prose := []string{}, []string{}
	for _, v := range segments {
		p := object(v)
		if p.Get("type") == "REASONING" {
			thoughts = append(thoughts, text(p.Get("body")))
		} else {
			prose = append(prose, text(p.Get("body")))
		}
	}
	reasoning := trim(strings.Join(thoughts, "\n"))
	if reasoning == "" {
		return nil
	}
	return message.Copy().Merge(New("content", strings.Join(prose, ""), "reasoning", reasoning))
}
func SourceObservation(reference *Object, role string, origin any) *Object {
	facts := New("kind", "message_source", "session_id", reference.Get("sessionId"), "message_id", reference.Get("messageId"), "role", role)
	n := number(reference.Get("createdAt"))
	if reference.Has("createdAt") && finite(n) && math.Abs(n) <= 8640000000000000 {
		t := time.UnixMilli(int64(math.Trunc(n))).UTC()
		year := t.Year()
		prefix := fmt.Sprintf("%04d", year)
		if year < 0 {
			prefix = fmt.Sprintf("-%06d", -year)
		} else if year > 9999 {
			prefix = fmt.Sprintf("+%06d", year)
		}
		facts.Set("created_at", prefix+t.Format("-01-02T15:04:05Z"))
	}
	if truth(origin) {
		facts.Set("origin", origin)
	}
	if truth(reference.Get("compacted")) {
		facts.Set("compacted", true)
	}
	return New("role", "system", "name", "clara_runtime", "content", "<clara_runtime>\n"+runtimeJSON(facts)+"\n</clara_runtime>")
}
