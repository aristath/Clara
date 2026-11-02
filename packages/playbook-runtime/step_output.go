package playbooks

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/kaptinlin/jsonrepair"
	"math"
	"regexp"
	"strings"
	"unicode/utf8"
)

var jsonFence = regexp.MustCompile("(?i)^```(?:json)?[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n```$")
var whitespace = regexp.MustCompile(`[\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]+`)
var yesWord = regexp.MustCompile(`\byes\b`)
var noWord = regexp.MustCompile(`\bno\b`)

func yesNo(raw string) string {
	s := strings.ToLower(j.Trim(raw))
	yes, no := yesWord.FindStringIndex(s), noWord.FindStringIndex(s)
	if yes != nil && yes[0] == 0 {
		return "true"
	}
	if no != nil && no[0] == 0 {
		return "false"
	}
	if yes != nil && no == nil {
		return "true"
	}
	if no != nil && yes == nil {
		return "false"
	}
	invalid("Condition answer must clearly start with yes or no. Received: %s", sliceText(raw, 120))
	return ""
}
func normalizeOutput(raw string) string {
	s := j.Trim(raw)
	if match := jsonFence.FindStringSubmatch(s); match != nil {
		s = j.Trim(match[1])
	}
	if s == "" {
		invalid("Step produced no output")
	}
	value, original := j.Decode([]byte(s))
	if original == nil {
		return jsonText(value)
	}
	candidate := s
	start := -1
	for _, ch := range []string{"{", "["} {
		if i := strings.Index(s, ch); i >= 0 && (start < 0 || i < start) {
			start = i
		}
	}
	end := max(strings.LastIndex(s, "}"), strings.LastIndex(s, "]"))
	embedded := start >= 0 && end >= start
	if embedded {
		candidate = j.Trim(s[start : end+1])
	}
	if !embedded && !strings.HasPrefix(j.Trim(candidate), "{") && !strings.HasPrefix(j.Trim(candidate), "[") {
		panic(syntaxFailure{s, original})
	}
	repaired, e := jsonrepair.Repair(repairText(candidate))
	if e == nil {
		if value, e = j.Decode([]byte(repaired)); e == nil {
			return jsonText(value)
		}
	}
	panic(syntaxFailure{s, original})
}
func parseItems(raw, mode string) *Object {
	items := []any{}
	if mode == "json-array" {
		parsed := parseJSON(raw)
		a, ok := parsed.([]any)
		if !ok {
			kind := "object"
			switch parsed.(type) {
			case string:
				kind = "string"
			case float64:
				kind = "number"
			case bool:
				kind = "boolean"
			}
			invalid("JSON array expected but got %s", kind)
		}
		for _, v := range a {
			if s, ok := v.(string); ok {
				items = append(items, s)
			} else {
				items = append(items, jsonText(v))
			}
		}
	} else {
		for _, line := range strings.Split(raw, "\n") {
			s := j.Trim(line)
			if s != "" {
				items = append(items, s)
			}
		}
	}
	return j.New("items", items)
}
func loopSummary(count float64, outputs []any) string {
	plural := "s"
	if count == 1 {
		plural = ""
	}
	header := fmt.Sprintf("Completed %s iteration%s", countText(count), plural)
	if len(outputs) == 0 {
		return header
	}
	lines := []string{}
	for i, v := range outputs[:min(20, len(outputs))] {
		s := j.Trim(whitespace.ReplaceAllString(text(v), " "))
		if s == "" {
			s = "(empty)"
		}
		if head := sliceText(s, 240); head != s {
			s = head + "..."
		}
		lines = append(lines, fmt.Sprintf("- %d: %s", i, s))
	}
	if len(outputs) > 20 {
		plural = "s"
		if len(outputs)-20 == 1 {
			plural = ""
		}
		lines = append(lines, fmt.Sprintf("- ... %d more iteration output%s omitted", len(outputs)-20, plural))
	}
	return header + ":\n" + strings.Join(lines, "\n")
}

// Repair libraries consume UTF-8; retain host lone surrogates as JSON escapes.
func repairText(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var out strings.Builder
	for len(s) > 0 {
		r, n := j.Rune(s)
		if r >= 0xd800 && r <= 0xdfff {
			fmt.Fprintf(&out, "\\u%04x", r)
		} else {
			out.WriteString(s[:n])
		}
		s = s[n:]
	}
	return out.String()
}

func countText(n float64) string {
	if math.IsNaN(n) {
		return "NaN"
	}
	if math.IsInf(n, 1) {
		return "Infinity"
	}
	if math.IsInf(n, -1) {
		return "-Infinity"
	}
	return j.String(n)
}
