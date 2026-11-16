package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
)

// Core keeps replay cursors and live events; their durable row projection has one owner.
func chatRunContent(events []any) *Object {
	parts := []any{}
	for _, value := range events {
		event := obj(value)
		switch event.Get("type") {
		case "retry":
			parts = arr(clone(obj(event.Get("content")).Get("parts")))
		case "text":
			text := str(event.Get("text"))
			if len(parts) > 0 && obj(parts[len(parts)-1]).Get("type") == "text" {
				last := obj(parts[len(parts)-1])
				last.Set("text", str(last.Get("text"))+text)
			} else if text != "" {
				parts = append(parts, New("type", "text", "text", text))
			}
		case "tool_call", "tool_result", "image", "audio", "video":
			parts = append(parts, clone(event))
		}
	}
	version := 1
	for _, value := range parts {
		if kind := obj(value).Get("type"); kind == "tool_call" || kind == "tool_result" {
			version = 2
		}
	}
	return New("version", version, "parts", parts)
}
func chatRunHasContent(message *Object) bool {
	if len(obj(message.Get("actions")).Keys()) > 0 {
		return true
	}
	for _, value := range arr(obj(message.Get("content")).Get("parts")) {
		part := obj(value)
		if part.Get("type") != "text" || j.Trim(str(part.Get("text"))) != "" {
			return true
		}
	}
	return false
}
func chatRunContentHash(content any) string {
	value, _ := j.Canonical(queueContent(content))
	return autonomyHash(value)
}
func chatRunReplyToken(message *Object) any {
	if message.Get("role") != "assistant" || message.Get("state") != "final" {
		return nil
	}
	parts := []any{}
	thinking := false
	for _, value := range arr(queueContent(message.Get("content")).Get("parts")) {
		part := obj(value)
		if part.Get("type") == "text" {
			text := str(part.Get("text"))
			if thinking {
				text = "<think>" + text
			}
			segments := reasoningSegments(text, false)
			thinking = len(segments) > 0 && truth(obj(segments[len(segments)-1]).Get("unclosed"))
			var visible strings.Builder
			for _, segment := range segments {
				if obj(segment).Get("type") == "MESSAGE" {
					visible.WriteString(str(obj(segment).Get("body")))
				}
			}
			if j.Trim(visible.String()) != "" {
				parts = append(parts, New("type", "text", "text", visible.String()))
			}
		} else if !thinking && (part.Get("type") == "image" || part.Get("type") == "audio" || part.Get("type") == "video") {
			parts = append(parts, part)
		}
	}
	if len(parts) == 0 {
		return nil
	}
	return autonomyHash(string(Encode(parts)))
}
func chatRunReadPending(chat, message *Object) bool {
	token := chatRunReplyToken(message)
	return token != nil && j.DeepEqual(token, obj(obj(obj(chat.Get("state")).Get("read")).Get("pending")).Get(string(Encode(message.Get("id")))))
}
func chatRunReadChanges(before, chat *Object) bool {
	meta := obj(obj(chat.Get("metadata")).Get("meta"))
	if worker(meta) || parseAutonomyMetadata(string(Encode(meta))) != nil || thoughtMetadata(meta) {
		return false
	}
	prior, current := New(), New()
	for _, value := range arr(before.Get("messages")) {
		message := obj(value)
		prior.Set(string(Encode(message.Get("id"))), chatRunReplyToken(message))
	}
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if token := chatRunReplyToken(message); token != nil {
			current.Set(string(Encode(message.Get("id"))), token)
		}
	}
	saved := obj(obj(chat.Get("state")).Get("read"))
	pending := New()
	if (obj(chat.Get("state")).Get("read") != nil && saved == nil) || (saved != nil && obj(saved.Get("pending")) == nil) {
		return false
	} // Preserve a damaged UI receipt while the reply remains publishable.
	for _, key := range obj(saved.Get("pending")).Keys() {
		if current.Has(key) {
			pending.Set(key, obj(saved.Get("pending")).Get(key))
		}
	}
	for _, key := range current.Keys() {
		if !j.DeepEqual(prior.Get(key), current.Get(key)) {
			pending.Set(key, current.Get(key))
		}
	}
	if j.DeepEqual(pending, obj(saved.Get("pending"))) || saved == nil && len(pending.Keys()) == 0 {
		return false
	}
	if saved == nil {
		saved = New("version", 1, "throughId", 0)
	} else {
		saved = saved.Copy()
	}
	saved.Set("pending", pending)
	chat.Ensure("state").Set("read", saved)
	return true
}
