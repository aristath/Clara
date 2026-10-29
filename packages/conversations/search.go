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

var reasoningTokens = regexp.MustCompile("`+|~{3,}|(?i:</?think>)")
var reasoningClose = regexp.MustCompile(`(?i:</think>)`)

func atFenceStart(text string, index int) bool {
	start := index
	for start > 0 && text[start-1] == ' ' {
		start--
		if index-start > 3 {
			return false
		}
	}
	return start == 0 || text[start-1] == '\n'
}

func visibleText(text string) string {
	var out strings.Builder
	offset, scan, inline, fenceLength := 0, 0, 0, 0
	fence := byte(0)
	for scan < len(text) {
		h := reasoningTokens.FindStringIndex(text[scan:])
		if h == nil {
			break
		}
		start, end := scan+h[0], scan+h[1]
		token := text[start:end]
		scan = end
		escapes := 0
		for i := start - 1; i >= 0 && text[i] == '\\'; i-- {
			escapes++
		}
		if escapes%2 != 0 {
			continue
		}
		code := token[0] == '`' || token[0] == '~'
		atStart := atFenceStart(text, start)
		if fence != 0 {
			if code && atStart && token[0] == fence && len(token) >= fenceLength {
				fence = 0
			}
			continue
		}
		if code {
			if inline > 0 {
				if token[0] == '`' && len(token) == inline {
					inline = 0
				}
			} else if len(token) >= 3 && atStart {
				fence = token[0]
				fenceLength = len(token)
			} else if token[0] == '`' {
				inline = len(token)
			}
			continue
		}
		if inline > 0 || strings.ToLower(token) != "<think>" {
			continue
		}
		close := reasoningClose.FindStringIndex(text[end:])
		if start > offset {
			out.WriteString(text[offset:start])
		}
		if close == nil {
			offset = len(text)
			scan = len(text)
		} else {
			offset = end + close[1]
			scan = offset
		}
	}
	if offset < len(text) {
		out.WriteString(text[offset:])
	}
	return out.String()
}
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
		attachments := []any{}
		for _, v := range arr(content.Get("parts")) {
			p := obj(v)
			kind := p.Get("type")
			if kind == "image" || kind == "audio" || kind == "video" {
				a := New("type", kind)
				for _, key := range []string{"assetId", "filename", "mimeType"} {
					if p.Has(key) {
						a.Set(key, p.Get(key))
					}
				}
				attachments = append(attachments, a)
			}
		}
		results = append(results, New(
			"messageId", match.message.Get("id"),
			"sessionId", match.metadata.Get("id"),
			"sessionName", match.metadata.Get("name"),
			"createdAt", match.message.Get("created_at"),
			"role", match.message.Get("role"),
			"attachments", attachments,
			"score", match.score,
			"snippet", sliceUTF16(match.text, match.start, match.start+1200),
		))
	}
	return results
}
