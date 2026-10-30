package conversations

import (
	"math"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/aristath/go-storage/jsonvalue"
)

// Objects retain the shared JavaScript JSON representation used by persisted hashes.
type Object = jsonvalue.Object

func New(fields ...any) *Object { return jsonvalue.New(fields...) }

func obj(v any) *Object { o, _ := v.(*Object); return o }

func arr(v any) []any { a, _ := v.([]any); return a }

func str(v any) string { s, _ := v.(string); return s }

func num(v any) float64 { n, _ := v.(float64); return n }

func strictEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case *Object:
		y, ok := b.(*Object)
		return ok && x == y
	}
	return false
}

func incrementRevision(v any) any {
	switch x := v.(type) {
	case float64:
		return x + 1
	case bool:
		if x {
			return float64(2)
		}
		return float64(1)
	default:
		return jsString(v) + "1"
	}
}

func Decode(b []byte) (any, error) { return jsonvalue.Decode(b) }

func quote(s string) string { return jsonvalue.Quote(s) }

func Encode(v any) []byte { return jsonvalue.Encode(v) }

func clone(v any) any { return jsonvalue.Clone(v) }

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

func isString(v any) bool { _, ok := v.(string); return ok }

func isNumber(v any) bool { _, ok := v.(float64); return ok }

func safeInt(v any) bool {
	n, ok := v.(float64)
	return ok && math.Abs(n) <= 9007199254740991 && math.Trunc(n) == n
}

func fallback(v any, d any) any {
	if v == nil {
		return d
	}
	return v
}

func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case *Object:
		return "[object Object]"
	case []any:
		s := []string{}
		for _, v := range x {
			if v == nil {
				s = append(s, "")
			} else {
				s = append(s, jsString(v))
			}
		}
		return strings.Join(s, ",")
	}
	return string(Encode(v))
}

func propertyString(o *Object, k string) string {
	if !o.Has(k) {
		return "undefined"
	}
	return jsString(o.Get(k))
}

func sliceUTF16(s string, start, end int) string {
	u := []uint16{}
	for len(s) > 0 && len(u) < end {
		r, n := wtfRune(s)
		s = s[n:]
		if r > 0xffff {
			a, b := utf16.EncodeRune(r)
			u = append(u, uint16(a), uint16(b))
		} else {
			u = append(u, uint16(r))
		}
	}
	if start < 0 {
		start = 0
	}
	if start > len(u) {
		start = len(u)
	}
	if end < start {
		end = start
	}
	if end > len(u) {
		end = len(u)
	}
	return fromUnits(u[start:end])
}

func wtfRune(s string) (rune, int) { return jsonvalue.Rune(s) }

func appendRune(b []byte, r rune) []byte { return jsonvalue.AppendRune(b, r) }

func codeUnits(s string) []uint16 {
	u := []uint16{}
	for len(s) > 0 {
		r, n := wtfRune(s)
		s = s[n:]
		if r > 0xffff {
			a, b := utf16.EncodeRune(r)
			u = append(u, uint16(a), uint16(b))
		} else {
			u = append(u, uint16(r))
		}
	}
	return u
}

func fromUnits(u []uint16) string {
	b := []byte{}
	for i := 0; i < len(u); i++ {
		r := rune(u[i])
		if r >= 0xd800 && r <= 0xdbff && i+1 < len(u) && u[i+1] >= 0xdc00 && u[i+1] <= 0xdfff {
			r = utf16.DecodeRune(r, rune(u[i+1]))
			i++
		}
		b = appendRune(b, r)
	}
	return string(b)
}

func diskText(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	for len(s) > 0 {
		r, n := wtfRune(s)
		s = s[n:]
		if r >= 0xd800 && r <= 0xdfff {
			r = utf8.RuneError
		}
		b.WriteRune(r)
	}
	return b.String()
}
