// Package transcript projects saved conversations into shareable, public prose.
package transcript

import (
	"strings"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

type Message struct {
	Role string
	Text string
}

// Clean deliberately ignores actions, tool payloads, context and other metadata.
func Clean(rows []any) []Message {
	result := []Message{}
	for _, row := range rows {
		message, ok := row.(*j.Object)
		if !ok {
			continue
		}
		role, _ := message.Get("role").(string)
		if role != "user" && role != "assistant" {
			continue
		}
		content := conversations.NormalizeContent(message.Get("content"))
		parts, _ := content.Get("parts").([]any)
		var body strings.Builder
		for _, value := range parts {
			part, ok := value.(*j.Object)
			if !ok {
				continue
			}
			switch part.Get("type") {
			case "text":
				body.WriteString(j.String(part.Get("text")))
			case "image":
				body.WriteString("\n[Image attached]\n")
			case "audio":
				body.WriteString("\n[Audio attached]\n")
			case "video":
				body.WriteString("\n[Video attached]\n")
			case "external_context":
				if role == "user" {
					body.WriteString("\n[File attached]\n")
				}
			}
		}
		text := body.String()
		if role == "assistant" {
			body.Reset()
			for _, value := range conversations.ReasoningSegments(text) {
				segment := value.(*j.Object)
				if segment.Get("type") == "MESSAGE" {
					body.WriteString(j.String(segment.Get("body")))
				}
			}
			text = body.String()
		}
		if text = strings.TrimSpace(text); text != "" {
			result = append(result, Message{role, text})
		}
	}
	return result
}

func Title(value string) string {
	value = strings.Join(strings.Fields(value), " ")
	if value == "" {
		return "Chat transcript"
	}
	return value
}

func Speaker(role string) string {
	if role == "user" {
		return "You"
	}
	return "Clara"
}

func Markdown(title string, messages []Message) []byte {
	var out strings.Builder
	out.WriteString("# " + Title(title) + "\n")
	for _, message := range messages {
		out.WriteString("\n## " + Speaker(message.Role) + "\n\n" + message.Text + "\n")
	}
	return []byte(out.String())
}
