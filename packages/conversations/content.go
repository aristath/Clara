package conversations

import (
	"github.com/aristath/go-storage/jsonvalue"
	"net/url"
	"strings"
)

func displayChatContent(value any) string {
	return displayChatText(queueContent(value))
}

// Display text shared by titles and notifications; tool/context bodies stay hidden.
func displayChatText(content *Object) string {
	parts := []string{}
	for _, value := range arr(content.Get("parts")) {
		part := obj(value)
		kind := str(part.Get("type"))
		switch kind {
		case "tool_call", "tool_result", "external_context":
			continue
		case "text":
			parts = append(parts, str(part.Get("text")))
		default:
			label := part.Get("filename")
			if kind == "image" && truth(part.Get("alt")) {
				label = part.Get("alt")
			}
			if !truth(label) {
				label = kind
			}
			title := "Image"
			if kind == "audio" {
				title = "Audio"
			} else if kind == "video" {
				title = "Video"
			}
			parts = append(parts, "["+title+": "+jsonvalue.String(label)+"]")
		}
	}
	return jsonvalue.Trim(strings.Join(parts, "\n"))
}

func isSpeech(r *Object) bool {
	return isString(r.Get("language")) && (jsonvalue.String(r.Get("mode")) == "custom" || jsonvalue.String(r.Get("mode")) == "design" || jsonvalue.String(r.Get("mode")) == "clone")
}

func normalizeParts(parts []any) []any {
	out := []any{}
	for _, v := range parts {
		r := obj(v)
		if !validPart(r) {
			continue
		}
		var p *Object
		switch r.Get("type") {
		case "text":
			p = New("type", "text", "text", jsonvalue.String(fallback(r.Get("text"), "")))
			if r.Get("source") == "speech" {
				p.Set("source", "speech")
				if a, ok := r.Get("transcriptions").([]any); ok {
					items := []any{}
					for _, v := range a {
						t := obj(v)
						if !isString(t.Get("deviceId")) || !isString(t.Get("label")) || !isString(t.Get("text")) || (t.Has("error") && !isString(t.Get("error"))) {
							continue
						}
						item := New("deviceId", t.Get("deviceId"), "label", t.Get("label"), "text", t.Get("text"))
						if t.Has("error") {
							item.Set("error", t.Get("error"))
						}
						items = append(items, item)
					}
					p.Set("transcriptions", items)
				}
			}
		case "tool_call":
			p = New("type", "tool_call", "id", r.Get("id"), "name", r.Get("name"), "args", fallback(r.Get("args"), New()))
			if s := normalizeShortcode(obj(r.Get("shortcode")), false); s != nil {
				p.Set("shortcode", s)
			}
		case "tool_result":
			p = New("type", "tool_result", "id", r.Get("id"), "name", r.Get("name"), "result", jsonvalue.String(fallback(r.Get("result"), "")))
			if r.Get("isError") == true {
				p.Set("isError", true)
			}
			if s := normalizeShortcode(obj(r.Get("shortcode")), true); s != nil {
				p.Set("shortcode", s)
			}
		case "external_context":
			label := "External context"
			if isString(r.Get("label")) && strings.TrimSpace(str(r.Get("label"))) != "" {
				label = str(r.Get("label"))
			}
			p = New("type", "external_context", "source", r.Get("source"), "label", label)
			if isString(r.Get("uri")) {
				p.Set("uri", r.Get("uri"))
			}
			if isString(r.Get("mimeType")) {
				p.Set("mimeType", r.Get("mimeType"))
			}
			if isNumber(r.Get("sizeBytes")) {
				p.Set("sizeBytes", r.Get("sizeBytes"))
			}
			p.Set("text", str(r.Get("text")))
			p.Set("capturedAt", float64(0))
			if isNumber(r.Get("capturedAt")) {
				p.Set("capturedAt", r.Get("capturedAt"))
			}
			p.Set("untrusted", true)
		case "audio":
			filename := any("speech.wav")
			if isString(r.Get("filename")) {
				filename = r.Get("filename")
			}
			p = New("type", "audio", "assetId", r.Get("assetId"), "mimeType", r.Get("mimeType"), "filename", filename)
			speech := isSpeech(obj(r.Get("speech")))
			if !speech {
				p.Set("url", "/api/assets/"+encodeURIComponent(str(r.Get("assetId"))))
			}
			if isString(r.Get("transcript")) {
				p.Set("transcript", r.Get("transcript"))
			}
			size := any(nil)
			if isNumber(r.Get("sizeBytes")) {
				size = r.Get("sizeBytes")
			}
			p.Set("sizeBytes", size)
			if r.Get("source") == "generated" || r.Get("source") == "tool" {
				p.Set("source", r.Get("source"))
			}
			if speech {
				p.Set("speech", r.Get("speech"))
			}
		case "image", "video":
			mime := any("application/octet-stream")
			if isString(r.Get("mimeType")) {
				mime = r.Get("mimeType")
			}
			filename := any("image")
			if isString(r.Get("filename")) {
				filename = r.Get("filename")
			}
			link := any("/api/assets/" + str(r.Get("assetId")))
			if isString(r.Get("url")) {
				link = r.Get("url")
			}
			p = New("type", r.Get("type"), "assetId", r.Get("assetId"), "mimeType", mime, "filename", filename, "url", link)
			if isString(r.Get("alt")) {
				p.Set("alt", r.Get("alt"))
			}
			for _, k := range []string{"width", "height", "sizeBytes"} {
				value := any(nil)
				if isNumber(r.Get(k)) {
					value = r.Get(k)
				}
				p.Set(k, value)
			}
			if s := r.Get("source"); s == "upload" || s == "camera" || s == "generated" || s == "tool" {
				p.Set("source", s)
			}
		}
		if p != nil {
			out = append(out, p)
		}
	}
	return out
}
func encodeURIComponent(s string) string {
	r := url.QueryEscape(s)
	r = strings.ReplaceAll(r, "+", "%20")
	for _, pair := range [][2]string{{"%21", "!"}, {"%27", "'"}, {"%28", "("}, {"%29", ")"}, {"%2A", "*"}, {"%7E", "~"}} {
		r = strings.ReplaceAll(r, pair[0], pair[1])
	}
	return r
}
func normalizeShortcode(r *Object, receipt bool) *Object {
	if !isString(r.Get("name")) {
		return nil
	}
	if receipt {
		if !isString(r.Get("callId")) {
			return nil
		}
		s := jsonvalue.String(r.Get("status"))
		if s != "pending" && s != "completed" && s != "failed" && s != "unknown" && s != "cancelled" {
			return nil
		}
		p := New("name", r.Get("name"), "callId", r.Get("callId"), "status", r.Get("status"))
		if isString(r.Get("jobId")) {
			p.Set("jobId", r.Get("jobId"))
		}
		return p
	}
	if !isString(r.Get("revision")) || !isString(r.Get("raw")) {
		return nil
	}
	notes := []any{}
	for _, v := range arr(r.Get("notes")) {
		if isString(v) {
			notes = append(notes, v)
		}
	}
	p := New("name", r.Get("name"), "revision", r.Get("revision"), "raw", r.Get("raw"), "notes", notes)
	if b, ok := r.Get("visible").(bool); ok {
		p.Set("visible", b)
	}
	if r.Get("continue_on_result") == true {
		p.Set("continue_on_result", true)
	}
	return p
}
