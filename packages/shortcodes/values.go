package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"regexp"
	"strings"
)

type Object = j.Object

func object(v any) *Object { o, _ := v.(*Object); return o }
func array(v any) []any    { a, _ := v.([]any); return a }
func text(v any) string    { s, _ := v.(string); return s }
func truth(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	default:
		return true
	}
}
func hasString(o *Object, k string) bool { _, ok := o.Get(k).(string); return ok }
func hasBool(o *Object, k string) bool   { _, ok := o.Get(k).(bool); return ok }
func contains(values []string, s string) bool {
	for _, v := range values {
		if v == s {
			return true
		}
	}
	return false
}
func blank(r rune) bool { return j.Trim(string(r)) == "" }

var decimal = regexp.MustCompile(`(?i)^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$`)

func equivalent(v any, kind string) any {
	if kind == "number" || kind == "integer" {
		if s, ok := v.(string); ok && decimal.MatchString(j.Trim(s)) {
			return j.Number(j.Trim(s))
		}
		return v
	}
	if kind == "boolean" {
		switch x := v.(type) {
		case float64:
			if x == 1 {
				return true
			}
			if x == 0 {
				return false
			}
		case string:
			switch strings.ToLower(j.Trim(x)) {
			case "true", "yes", "on", "1":
				return true
			case "false", "no", "off", "0":
				return false
			}
		}
	}
	return v
}
