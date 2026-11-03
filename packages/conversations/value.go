package conversations

import (
	"math"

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
		return jsonvalue.String(v) + "1"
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

func safeInt(v any) bool { return jsonvalue.SafeInteger(v) }

func fallback(v any, d any) any {
	if v == nil {
		return d
	}
	return v
}

func propertyString(o *Object, k string) string {
	if !o.Has(k) {
		return "undefined"
	}
	return jsonvalue.String(o.Get(k))
}

func sliceUTF16(s string, start, end int) string { return jsonvalue.SliceUTF16(s, start, end) }

func wtfRune(s string) (rune, int) { return jsonvalue.Rune(s) }

func appendRune(b []byte, r rune) []byte { return jsonvalue.AppendRune(b, r) }

func codeUnits(s string) []uint16 { return jsonvalue.CodeUnits(s) }

func fromUnits(u []uint16) string { return jsonvalue.FromUnits(u) }

func messageByID(chat *Object, id any) *Object {
	if id == nil {
		return nil
	}
	for _, message := range arr(chat.Get("messages")) {
		if strictEqual(obj(message).Get("id"), id) {
			return obj(message)
		}
	}
	return nil
}
