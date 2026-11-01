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
