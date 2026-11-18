package conversations

import (
	"regexp"
	"strings"
)

var reasoningTokens = regexp.MustCompile("`+|~{3,}|</?[tT][hH][iI][nN][kK]>")
var reasoningClose = regexp.MustCompile(`</[tT][hH][iI][nN][kK]>`)

// ReasoningSegments preserves Markdown examples and escaped tags as literal prose.
func ReasoningSegments(s string) []any { return reasoningSegments(s, true) }

func reasoningSegments(s string, caseInsensitive bool) []any {
	segments := []any{}
	offset, scan, inline, fenceLength := 0, 0, 0, 0
	var fence byte
	for scan < len(s) {
		loc := reasoningTokens.FindStringIndex(s[scan:])
		if loc == nil {
			break
		}
		start, end := scan+loc[0], scan+loc[1]
		token := s[start:end]
		scan = end
		escapes := 0
		for i := start - 1; i >= 0 && s[i] == '\\'; i-- {
			escapes++
		}
		if escapes%2 != 0 {
			continue
		}
		code := token[0] == '`' || token[0] == '~'
		lineStart := strings.LastIndex(s[:start], "\n") + 1
		atStart := start-lineStart <= 3 && strings.Trim(s[lineStart:start], " ") == ""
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
		if inline > 0 || (caseInsensitive && strings.ToLower(token) != "<think>") || (!caseInsensitive && token != "<think>") {
			continue
		}
		var close []int
		if caseInsensitive {
			close = reasoningClose.FindStringIndex(s[end:])
		} else if index := strings.Index(s[end:], "</think>"); index >= 0 {
			close = []int{index, index + len("</think>")}
		}
		if start > offset {
			segments = append(segments, New("type", "MESSAGE", "body", s[offset:start]))
		}
		bodyEnd := len(s)
		if close != nil {
			bodyEnd = end + close[0]
		}
		segment := New("type", "REASONING", "body", s[end:bodyEnd])
		if close == nil {
			segment.Set("unclosed", true)
			offset = len(s)
		} else {
			offset = end + close[1]
		}
		segments = append(segments, segment)
		scan = offset
	}
	if offset < len(s) || len(segments) == 0 {
		segments = append(segments, New("type", "MESSAGE", "body", s[offset:]))
	}
	return segments
}
func visibleText(s string) string {
	var out strings.Builder
	for _, v := range ReasoningSegments(s) {
		p := obj(v)
		if p.Get("type") == "MESSAGE" {
			out.WriteString(str(p.Get("body")))
		}
	}
	return out.String()
}
