package jsonvalue

import (
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode/utf16"
)

func CodeUnits(s string) []uint16 {
	out := []uint16{}
	for len(s) > 0 {
		r, n := Rune(s)
		s = s[n:]
		if r > 0xffff {
			a, b := utf16.EncodeRune(r)
			out = append(out, uint16(a), uint16(b))
		} else {
			out = append(out, uint16(r))
		}
	}
	return out
}
func CompareUTF16(a, b string) bool {
	x, y := CodeUnits(a), CodeUnits(b)
	for i := 0; i < len(x) && i < len(y); i++ {
		if x[i] != y[i] {
			return x[i] < y[i]
		}
	}
	return len(x) < len(y)
}
func Canonical(v any) (string, error) {
	switch x := v.(type) {
	case *Object:
		keys := x.Keys()
		sort.Slice(keys, func(i, k int) bool { return CompareUTF16(keys[i], keys[k]) })
		out := []string{}
		for _, key := range keys {
			s, e := Canonical(x.Get(key))
			if e != nil {
				return "", e
			}
			out = append(out, Quote(key)+":"+s)
		}
		return "{" + strings.Join(out, ",") + "}", nil
	case []any:
		out := []string{}
		for _, value := range x {
			s, e := Canonical(value)
			if e != nil {
				return "", e
			}
			out = append(out, s)
		}
		return "[" + strings.Join(out, ",") + "]", nil
	case float64:
		if math.IsInf(x, 0) || math.IsNaN(x) {
			return "", errors.New("canonicalJsonLoose: non-finite number " + fmt.Sprint(x))
		}
		return string(Encode(x)), nil
	case nil, string, bool:
		return string(Encode(x)), nil
	default:
		return "", errors.New("canonicalJsonLoose: unsupported value type")
	}
}

func SliceUTF16(s string, start, end int) string {
	u := []uint16{}
	for len(s) > 0 && len(u) < end {
		r, n := Rune(s)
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
	return FromUnits(u[start:end])
}

func FromUnits(u []uint16) string {
	b := []byte{}
	for i := 0; i < len(u); i++ {
		r := rune(u[i])
		if r >= 0xd800 && r <= 0xdbff && i+1 < len(u) && u[i+1] >= 0xdc00 && u[i+1] <= 0xdfff {
			r = utf16.DecodeRune(r, rune(u[i+1]))
			i++
		}
		b = AppendRune(b, r)
	}
	return string(b)
}
