// Package chatcontext prepares model context without owning transcripts or model calls.
package chatcontext

import (
	"crypto/sha256"
	"fmt"
	"math"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

type Object = j.Object

var New = j.New

func object(v any) *Object { o, _ := v.(*Object); return o }
func array(v any) []any    { a, _ := v.([]any); return a }
func text(v any) string    { s, _ := v.(string); return s }
func number(v any) float64 {
	switch n := j.Number(v).(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case uint64:
		return float64(n)
	default:
		return math.NaN()
	}
}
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
	}
	return true
}
func finite(n float64) bool { return !math.IsNaN(n) && !math.IsInf(n, 0) }

// Match ECMAScript whitespace, including non-breaking spaces and BOM.
func pattern(s string) *regexp.Regexp {
	const spaces = `\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`
	s = strings.ReplaceAll(s, `[\s/>]`, `[`+spaces+`/>]`)
	s = strings.ReplaceAll(s, `[,.!\s]`, `[,.!`+spaces+`]`)
	s = strings.ReplaceAll(s, `[.!\s]`, `[.!`+spaces+`]`)
	s = strings.ReplaceAll(s, `\s`, `[`+spaces+`]`)
	s = strings.ReplaceAll(s, `\S`, `[^`+spaces+`]`)
	return regexp.MustCompile(s)
}
func numberText(n float64) string {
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
func trim(s string) string { return j.Trim(s) }
func js(v any) string      { return string(j.Encode(v)) }
func hash(v any) string    { return fmt.Sprintf("%x", sha256.Sum256([]byte(j.UTF8(js(v))))) }
func runtimeJSON(v any) string {
	return strings.NewReplacer("<", `\u003c`, ">", `\u003e`, "&", `\u0026`).Replace(js(v))
}

func RuntimeJSON(value any) string { return runtimeJSON(value) }

// RuntimeObservation identifies harness data using the shared model projection policy.
func RuntimeObservation(m *Object) bool {
	role, name := text(m.Get("role")), text(m.Get("name"))
	if role == "user" && name == "clara_control" {
		return true
	}
	if role != "system" && role != "user" {
		return false
	}
	switch name {
	case "clara_runtime", "clara_recovery", "recalled_memory", "clara_inner_reflection":
		return true
	}
	return false
}
func recollection(m *Object) bool {
	return (m.Get("role") == "system" || m.Get("role") == "user") && m.Get("name") == "recalled_memory"
}
func reasoning(m *Object) string {
	if m.Get("role") == "assistant" {
		return text(m.Get("reasoning"))
	}
	return ""
}
