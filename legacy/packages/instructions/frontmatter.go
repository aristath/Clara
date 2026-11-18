package instructions

import (
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

// JavaScript whitespace, including BOM and excluding Unicode's additional NEL.
func whitespace(r rune) bool { return r == '\ufeff' || r != '\u0085' && unicode.IsSpace(r) }
func trim(s string) string   { return strings.TrimFunc(s, whitespace) }

var listItem = regexp.MustCompile(`^[ \t]+-[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]+([^\r\n\x{2028}\x{2029}]+)$`)
var numericLiteral = regexp.MustCompile(`^-?\d+(\.\d+)?$`)

func ParseFrontmatter(raw string) (map[string]any, string) {
	text := strings.ReplaceAll(raw, "\r\n", "\n")
	meta := map[string]any{}
	if !strings.HasPrefix(text, "---\n") {
		return meta, text
	}
	end := strings.Index(text[4:], "\n---\n")
	bodyStart := 0
	if end >= 0 {
		end += 4
		bodyStart = end + 5
	} else if strings.HasSuffix(text, "\n---") {
		end = len(text) - 4
		bodyStart = len(text)
	} else {
		return meta, text
	}
	listKey, listActive := "", false
	front := ""
	if end >= 4 {
		front = text[4:end]
	}
	for _, line := range strings.Split(front, "\n") {
		if match := listItem.FindStringSubmatch(line); match != nil && listActive {
			if list, ok := meta[listKey].([]string); ok {
				meta[listKey] = append(list, trim(match[1]))
				continue
			}
		}
		listActive = false
		key, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		key, value = trim(key), trim(value)
		switch {
		case value == "":
			meta[key] = []string{}
			listKey, listActive = key, true
		case len(value) >= 2 && (value[0] == '"' && value[len(value)-1] == '"' || value[0] == '\'' && value[len(value)-1] == '\''):
			meta[key] = value[1 : len(value)-1]
		case value == "true" || value == "false":
			meta[key] = value == "true"
		case numericLiteral.MatchString(value):
			n, _ := strconv.ParseFloat(value, 64)
			meta[key] = n
		default:
			meta[key] = value
		}
	}
	return meta, text[bodyStart:]
}
