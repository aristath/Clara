package jsonvalue

import (
	"math"
	"slices"
)

// DeepEqual compares JSON values as JavaScript's isDeepStrictEqual does: object
// insertion order is immaterial, arrays retain order, and signed zero differs.
func DeepEqual(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case *Object:
		y, ok := b.(*Object)
		if !ok || (x == nil) != (y == nil) || len(x.Keys()) != len(y.Keys()) {
			return false
		}
		for _, k := range x.Keys() {
			if !y.Has(k) || !DeepEqual(x.Get(k), y.Get(k)) {
				return false
			}
		}
		return true
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !DeepEqual(x[i], y[i]) {
				return false
			}
		}
		return true
	case string:
		y, ok := b.(string)
		return ok && slices.Equal(CodeUnits(x), CodeUnits(y))
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case float64:
		y, ok := b.(float64)
		return ok && ((math.IsNaN(x) && math.IsNaN(y)) || x == y && (x != 0 || math.Signbit(x) == math.Signbit(y)))
	default:
		return false
	}
}
