package conversations

import (
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

func SearchableText(content *Object, includeArchived bool, role string) string {
	pieces := []string{}
	for _, v := range arr(content.Get("parts")) {
		p := obj(v)
		kind := str(p.Get("type"))
		if !includeArchived && (kind == "tool_call" || kind == "tool_result" || kind == "external_context") {
			continue
		}
		var text string
		switch kind {
		case "text":
			text = str(p.Get("text"))
			if !includeArchived && role == "assistant" {
				text = visibleText(text)
			}
		case "tool_call":
			args := "undefined"
			if p.Has("args") {
				args = string(Encode(p.Get("args")))
			}
			text = propertyString(p, "name") + " " + args
		case "tool_result":
			text = propertyString(p, "name") + " " + propertyString(p, "result")
		case "external_context":
			text = propertyString(p, "label") + " " + propertyString(p, "text")
		default:
			text = propertyString(p, "filename") + " " + propertyString(p, "assetId")
		}
		pieces = append(pieces, text)
	}
	return strings.Join(pieces, "\n")
}

// AttachmentReferences is shared by search results and exact-message tools.
func AttachmentReferences(content *Object) []any {
	result := []any{}
	for _, value := range arr(content.Get("parts")) {
		part := obj(value)
		kind := part.Get("type")
		if kind != "image" && kind != "audio" && kind != "video" {
			continue
		}
		ref := New("type", kind)
		for _, field := range []string{"assetId", "filename", "mimeType"} {
			if part.Has(field) {
				ref.Set(field, part.Get(field))
			}
		}
		result = append(result, ref)
	}
	return result
}

var wordsPattern = regexp.MustCompile(`[\p{L}\p{N}_-]+`)

func lower(s string) string { return cases.Lower(language.Und).String(s) }

type searchMatch struct {
	metadata, message           *Object
	text                        string
	start                       int
	score, createdAt, messageID float64
}

func Search(chats []any, query string, options *Object) []any {
	words := []string{}
	seen := map[string]bool{}
	for _, w := range wordsPattern.FindAllString(lower(query), -1) {
		if !seen[w] {
			seen[w] = true
			words = append(words, w)
		}
	}
	if len(words) == 0 {
		return []any{}
	}
	candidates := []searchMatch{}
	for _, v := range chats {
		chat := obj(v)
		m := obj(chat.Get("metadata"))
		meta := obj(m.Get("meta"))
		if m.Get("id") == "system_notifications" || obj(meta.Get("privacy")).Get("private") == true || worker(meta) {
			continue
		}
		for _, v := range arr(chat.Get("messages")) {
			message := obj(v)
			if message.Get("state") != "final" {
				continue
			}
			content := obj(message.Get("content"))
			text := SearchableText(content, truth(options.Get("includeArchived")), str(message.Get("role")))
			normalized := lower(text)
			matches, first := 0, math.MaxInt
			for _, word := range words {
				if i := strings.Index(normalized, word); i >= 0 {
					matches++
					first = min(first, i)
				}
			}
			if matches == 0 {
				continue
			}
			start := max(0, len(utf16.Encode([]rune(normalized[:first])))-160)
			candidates = append(candidates, searchMatch{
				metadata:  m,
				message:   message,
				text:      text,
				start:     start,
				score:     float64(matches) / float64(len(words)),
				createdAt: num(message.Get("created_at")),
				messageID: num(message.Get("id")),
			})
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if a.score != b.score {
			return a.score > b.score
		}
		if a.createdAt != b.createdAt {
			return a.createdAt > b.createdAt
		}
		return a.messageID > b.messageID
	})
	limit := float64(5)
	if options.Get("limit") != nil {
		limit = num(options.Get("limit"))
		if s, ok := options.Get("limit").(string); ok {
			switch s {
			case "NaN":
				limit = math.NaN()
			case "Infinity":
				limit = math.Inf(1)
			case "-Infinity":
				limit = math.Inf(-1)
			}
		}
	}
	limit = math.Max(1, math.Min(20, math.Floor(limit)))
	if math.IsNaN(limit) {
		return []any{}
	}
	if len(candidates) > int(limit) {
		candidates = candidates[:int(limit)]
	}
	results := make([]any, 0, len(candidates))
	for _, match := range candidates {
		content := obj(match.message.Get("content"))
		results = append(results, New(
			"messageId", match.message.Get("id"),
			"sessionId", match.metadata.Get("id"),
			"sessionName", match.metadata.Get("name"),
			"createdAt", match.message.Get("created_at"),
			"role", match.message.Get("role"),
			"attachments", AttachmentReferences(content),
			"score", match.score,
			"snippet", sliceUTF16(match.text, match.start, match.start+1200),
		))
	}
	return results
}
