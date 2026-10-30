// Package automations owns Clara's rules, run decisions, schedules and durable records.
package automations

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"math"
	"strconv"
	"strings"
	"unicode/utf16"
)

type Object = j.Object

var newObject = j.New

func obj(v any) *Object     { o, _ := v.(*Object); return o }
func arr(v any) []any       { a, _ := v.([]any); return a }
func text(v any) string     { s, _ := v.(string); return s }
func num(v any) float64     { n, _ := v.(float64); return n }
func boolean(v any) bool    { b, _ := v.(bool); return b }
func clone(v any) any       { return j.Clone(v) }
func lower(s string) string { return cases.Lower(language.Und).String(s) }
func safe(v any) bool {
	n, ok := v.(float64)
	return ok && !math.IsNaN(n) && !math.IsInf(n, 0) && math.Abs(n) <= 9007199254740991 && math.Trunc(n) == n
}
func requiredInt(v any, min, max float64, code string) (float64, error) {
	if !safe(v) || num(v) < min || num(v) > max {
		return 0, errors.New(code)
	}
	return num(v), nil
}
func utf16len(s string) int {
	length := 0
	for len(s) > 0 {
		r, size := j.Rune(s)
		s = s[size:]
		length++
		if r > 0xffff {
			length++
		}
	}
	return length
}
func cut(s string, n int) string {
	if utf16len(s) <= n {
		return s
	}
	b := []uint16{}
	for len(s) > 0 && len(b) < n {
		r, k := j.Rune(s)
		s = s[k:]
		if r > 0xffff {
			a, c := utf16.EncodeRune(r)
			b = append(b, uint16(a))
			if len(b) < n {
				b = append(b, uint16(c))
			}
		} else {
			b = append(b, uint16(r))
		}
	}
	out := []byte{}
	for i := 0; i < len(b); i++ {
		r := rune(b[i])
		if r >= 0xd800 && r <= 0xdbff && i+1 < len(b) && b[i+1] >= 0xdc00 && b[i+1] <= 0xdfff {
			r = utf16.DecodeRune(r, rune(b[i+1]))
			i++
		}
		out = j.AppendRune(out, r)
	}
	return string(out)
}
func bounded(v any, max int, code string, multiline bool) (string, error) {
	s, ok := v.(string)
	s = trim(s)
	if !ok || s == "" || utf16len(s) > max {
		return "", errors.New(code)
	}
	for _, r := range s {
		if r == 127 || (r < 32 && (!multiline || (r != 9 && r != 10 && r != 13))) {
			return "", errors.New(code)
		}
	}
	return s, nil
}
func plain(v any, code string) (*Object, error) {
	o := obj(v)
	if o == nil {
		return nil, errors.New(code)
	}
	return o, nil
}
func unknown(o *Object, allowed []string, code string) error {
	for _, k := range o.Keys() {
		found := false
		for _, a := range allowed {
			if k == a {
				found = true
				break
			}
		}
		if !found {
			return errors.New(code)
		}
	}
	return nil
}
func oneOf(v any, allowed []string, code string) (string, error) {
	s, ok := v.(string)
	if ok {
		for _, a := range allowed {
			if s == a {
				return s, nil
			}
		}
	}
	return "", errors.New(code)
}

var uuid = randomUUID

func randomUUID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	s := hex.EncodeToString(b)
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}
func jsText(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case nil:
		return "null"
	case bool:
		return strconv.FormatBool(x)
	case float64:
		return string(j.Encode(x))
	default:
		return fmt.Sprint(v)
	}
}
func fallback(v, d any) any {
	if v == nil {
		return d
	}
	return v
}

func trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return (r >= 9 && r <= 13) || r == 32 || r == 0xa0 || r == 0x1680 || (r >= 0x2000 && r <= 0x200a) || r == 0x2028 || r == 0x2029 || r == 0x202f || r == 0x205f || r == 0x3000 || r == 0xfeff
	})
}
