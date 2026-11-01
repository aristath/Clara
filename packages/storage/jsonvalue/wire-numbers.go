package jsonvalue

import (
	"errors"
	"math"
	"strconv"
)

// EncodeSpecialNumbers retains JavaScript numbers JSON normally erases. Paths
// are separate metadata so ordinary user objects and numeric-looking strings
// cannot be mistaken for a transport marker. The supplied value is not mutated.
func EncodeSpecialNumbers(value any) (any, []any) {
	numbers := []any{}
	var walk func(any, []any) any
	walk = func(value any, path []any) any {
		switch v := value.(type) {
		case float64:
			kind := ""
			if math.IsNaN(v) {
				kind = "NaN"
			} else if math.IsInf(v, 1) {
				kind = "Infinity"
			} else if math.IsInf(v, -1) {
				kind = "-Infinity"
			} else if v == 0 && math.Signbit(v) {
				kind = "-0"
			}
			if kind != "" {
				numbers = append(numbers, New("path", append([]any{}, path...), "value", kind))
				return nil
			}
			return v
		case *Object:
			if v == nil {
				return nil
			}
			r := New()
			for _, key := range v.Keys() {
				r.Set(key, walk(v.Get(key), append(append([]any{}, path...), key)))
			}
			return r
		case []any:
			r := make([]any, len(v))
			for i, value := range v {
				r[i] = walk(value, append(append([]any{}, path...), float64(i)))
			}
			return r
		default:
			return v
		}
	}
	return walk(value, nil), numbers
}

// DecodeSpecialNumbers restores the explicitly marked paths of an owned decoded
// JSON value. Invalid metadata is rejected without interpreting user payloads.
func DecodeSpecialNumbers(value any, numbers []any) (any, error) {
	invalid := errors.New("Invalid special-number transport metadata")
	for _, entry := range numbers {
		record, ok := entry.(*Object)
		if !ok || record == nil {
			return nil, invalid
		}
		kind, ok := record.Get("value").(string)
		if !ok {
			return nil, invalid
		}
		if kind != "NaN" && kind != "Infinity" && kind != "-Infinity" && kind != "-0" {
			return nil, invalid
		}
		n, err := strconv.ParseFloat(kind, 64)
		if err != nil {
			return nil, invalid
		}
		path, ok := record.Get("path").([]any)
		if !ok {
			return nil, invalid
		}
		if len(path) == 0 {
			value = n
			continue
		}
		current := value
		for i, key := range path {
			last := i == len(path)-1
			switch parent := current.(type) {
			case *Object:
				k, ok := key.(string)
				if !ok || parent == nil || !parent.Has(k) {
					return nil, invalid
				}
				if last {
					parent.Set(k, n)
				} else {
					current = parent.Get(k)
				}
			case []any:
				k, ok := key.(float64)
				if !ok || k < 0 || k >= float64(len(parent)) || math.Trunc(k) != k {
					return nil, invalid
				}
				if last {
					parent[int(k)] = n
				} else {
					current = parent[int(k)]
				}
			default:
				return nil, invalid
			}
		}
	}
	return value, nil
}
