package jsonvalue

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"
)

// JSONSyntaxError preserves the JSON.parse diagnostics exposed by existing
// application APIs. The standard decoder remains the parser; this only formats
// its failure and UTF-16 source position. Valid input returns an empty string.
func JSONSyntaxError(raw string) string {
	var value json.RawMessage
	err := json.Unmarshal([]byte(raw), &value)
	if err == nil {
		return ""
	}
	var syntax *json.SyntaxError
	if !errors.As(err, &syntax) {
		return err.Error()
	}
	position := int(syntax.Offset) - 1
	end := strings.HasPrefix(syntax.Error(), "unexpected end")
	if end {
		position = len(raw)
	}
	position = max(0, min(position, len(raw)))
	for position > 0 && position < len(raw) && !utf8.RuneStart(raw[position]) {
		position--
	}
	at := func(message string) string {
		prefix := CodeUnits(raw[:position])
		line, column := 1, 1
		for i, unit := range prefix {
			if unit == '\r' || unit == '\n' {
				if unit != '\n' || i == 0 || prefix[i-1] != '\r' {
					line++
				}
				column = 1
			} else {
				column++
			}
		}
		if !strings.HasSuffix(message, "JSON") {
			message += " in JSON"
		}
		return fmt.Sprintf("%s at position %d (line %d column %d)", message, len(prefix), line, column)
	}
	message := syntax.Error()
	if strings.Contains(message, "invalid escape sequence") {
		escape, _ := strconv.Unquote(strings.TrimSuffix(strings.TrimPrefix(message, "invalid escape sequence "), " in string"))
		if strings.HasPrefix(escape, "\\u") {
			if begin := strings.LastIndex(raw[:min(int(syntax.Offset), len(raw))], escape); begin >= 0 {
				for position = begin + 2; position < min(begin+6, len(raw)); position++ {
					if !strings.ContainsRune("0123456789abcdefABCDEF", rune(raw[position])) {
						break
					}
				}
			}
			return at("Bad Unicode escape")
		}
		if position < len(raw) && raw[position] < utf8.RuneSelf {
			return at("Bad escaped character")
		}
		return jsonUnexpectedToken(raw, position)
	}
	if position < len(raw) && position > 0 && raw[position-1] == '0' && raw[position] >= '0' && raw[position] <= '9' {
		return at("Unexpected number")
	}
	for _, rule := range [][2]string{
		{"in string", "Bad control character in string literal"},
		{"after object key:value pair", "Expected ',' or '}' after property value"},
		{"after array element", "Expected ',' or ']' after array element"},
		{"after object key", "Expected ':' after property name"},
		{"after top-level value", "Unexpected non-whitespace character after JSON"},
	} {
		if strings.Contains(message, rule[0]) {
			return at(rule[1])
		}
	}
	// Token context distinguishes incomplete objects, keys and arrays without
	// maintaining a second JSON parser or constructing another parsed value.
	type container struct {
		kind   json.Delim
		key    bool
		values int
	}
	stack := []container{}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	last := 0
	consume := func() {
		if len(stack) == 0 {
			return
		}
		c := &stack[len(stack)-1]
		if c.kind == '{' && c.key {
			c.key = false
		} else {
			c.key = c.kind == '{'
			c.values++
		}
	}
	for {
		token, failure := decoder.Token()
		if failure != nil {
			break
		}
		if delimiter, ok := token.(json.Delim); ok {
			if delimiter == '{' || delimiter == '[' {
				consume()
				stack = append(stack, container{kind: delimiter, key: delimiter == '{'})
			} else if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		} else {
			consume()
		}
		last = int(decoder.InputOffset())
	}
	tail := strings.Trim(raw[last:], " \r\n\t")
	valueTail := strings.TrimLeft(tail, ":, \r\n\t")
	if end && strings.HasPrefix(valueTail, "\"") {
		for i := 1; i < len(valueTail); i++ {
			if valueTail[i] != '\\' {
				continue
			}
			i++
			if i == len(valueTail) {
				return "Unexpected end of JSON input"
			}
			if valueTail[i] == 'u' && len(valueTail)-i <= 4 {
				return at("Bad Unicode escape")
			}
		}
		return at("Unterminated string")
	}
	if strings.Contains(message, "numeric literal") || end && valueTail != "" && strings.ContainsRune("-0123456789", rune(valueTail[0])) {
		prefix := raw[:position]
		switch {
		case strings.HasSuffix(prefix, "."):
			return at("Unterminated fractional number")
		case strings.HasSuffix(prefix, "e"), strings.HasSuffix(prefix, "E"), strings.HasSuffix(prefix, "e+"), strings.HasSuffix(prefix, "E+"), strings.HasSuffix(prefix, "e-"), strings.HasSuffix(prefix, "E-"):
			return at("Exponent part is missing a number")
		case strings.HasSuffix(prefix, "-"):
			return at("No number after minus sign")
		}
	}
	if end && valueTail != "" {
		return "Unexpected end of JSON input"
	}
	if len(stack) > 0 {
		c := stack[len(stack)-1]
		if c.kind == '{' && c.key {
			if c.values == 0 {
				return at("Expected property name or '}'")
			}
			if strings.HasPrefix(tail, ",") {
				return at("Expected double-quoted property name")
			}
			if end {
				return at("Expected ',' or '}' after property value")
			}
		}
		if end && c.kind == '{' && !c.key && !strings.Contains(tail, ":") {
			return at("Expected ':' after property name")
		}
		if end && c.kind == '[' && c.values > 0 && tail == "" {
			return at("Expected ',' or ']' after array element")
		}
	}
	if end {
		return "Unexpected end of JSON input"
	}
	if position < len(raw) {
		if raw[position] == '"' {
			return at("Unexpected string")
		}
		if strings.ContainsRune("-0123456789", rune(raw[position])) {
			return at("Unexpected number")
		}
	}
	return jsonUnexpectedToken(raw, position)
}

func jsonUnexpectedToken(raw string, position int) string {
	if raw == "undefined" || raw == "NaN" || raw == "Infinity" {
		return "\"" + raw + "\" is not valid JSON"
	}
	length, offset := len(CodeUnits(raw)), len(CodeUnits(raw[:position]))
	preview := "\"" + raw + "\""
	if length > 20 {
		switch {
		case offset < 10:
			preview = "\"" + SliceUTF16(raw, 0, offset+10) + "\"..."
		case offset >= length-10:
			preview = "...\"" + SliceUTF16(raw, offset-10, length) + "\""
		default:
			preview = "...\"" + SliceUTF16(raw, offset-10, offset+10) + "\"..."
		}
	}
	return fmt.Sprintf("Unexpected token '%s', %s is not valid JSON", SliceUTF16(raw, offset, offset+1), preview)
}
