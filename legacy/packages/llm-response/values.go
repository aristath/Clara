// Package response owns model requests and response interpretation; callers own actions.
package response

import (
	"math"
	"regexp"
	"strconv"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

type Object = j.Object

var New = j.New

func obj(v any) *Object { o, _ := v.(*Object); return o }
func arr(v any) []any   { a, _ := v.([]any); return a }
func text(v any) string { s, _ := v.(string); return s }
func num(v any) float64 {
	switch n := v.(type) {
	case nil:
		return 0
	case float64:
		return n
	case int:
		return float64(n)
	case bool:
		if n {
			return 1
		}
		return 0
	case string:
		s := j.Trim(n)
		if s == "" {
			return 0
		}
		value, err := strconv.ParseFloat(s, 64)
		if err == nil {
			return value
		}
	}
	return math.NaN()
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
func js(v any) string { return string(j.Encode(v)) }
func rx(s string) *regexp.Regexp {
	return regexp.MustCompile(strings.ReplaceAll(s, `\s`, `[\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`))
}
func runtime(v any) string {
	return "<clara_runtime>\n" + strings.NewReplacer("<", `\u003c`, ">", `\u003e`, "&", `\u0026`).Replace(js(v)) + "\n</clara_runtime>"
}
