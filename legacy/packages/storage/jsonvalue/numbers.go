package jsonvalue

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
)

// Number accepts an equivalent numeric spelling without changing opaque data.
// Uninterpretable values are retained so the owning domain can explain repairs.
func Number(value any) any {
	text, ok := value.(string)
	if !ok {
		return value
	}
	n, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
	if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
		return value
	}
	return n
}

// IntegerString normalizes strings accepted by JavaScript's Number followed by
// Number.isSafeInteger. Keep uninterpretable input intact for the domain's error.
func IntegerString(raw string) any {
	text := Trim(raw)
	var value any
	switch {
	case text == "":
		value = float64(0)
	case strings.ContainsAny(text, "_pP"):
		return raw
	case len(text) > 2 && text[0] == '0' && strings.ContainsRune("xXbBoO", rune(text[1])):
		n, err := strconv.ParseUint(text, 0, 64)
		if err != nil {
			return raw
		}
		value = float64(n)
	default:
		value = Number(text)
	}
	if SafeInteger(value) {
		return value
	}
	return raw
}

// NumberFields returns an owned map with only the declared numeric fields normalized.
func NumberFields(source map[string]any, fields ...string) map[string]any {
	result := make(map[string]any, len(source))
	for key, value := range source {
		result[key] = value
	}
	for _, key := range fields {
		if value, ok := result[key]; ok {
			result[key] = Number(value)
		}
	}
	return result
}
func Numbers(values []any) []any {
	result := make([]any, len(values))
	for i, value := range values {
		result[i] = Number(value)
	}
	return result
}
func Bool(value any) any {
	switch v := value.(type) {
	case json.Number:
		if v == "1" {
			return true
		}
		if v == "0" {
			return false
		}
	case string:
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "true", "yes", "1":
			return true
		case "false", "no", "0":
			return false
		}
	case float64:
		if v == 1 {
			return true
		}
		if v == 0 {
			return false
		}
	}
	return value
}
