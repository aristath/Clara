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
	"strconv"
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
func safe(v any) bool       { return j.SafeInteger(v) }
func requiredInt(v any, min, max float64, code string) (float64, error) {
	if !safe(v) || num(v) < min || num(v) > max {
		return 0, errors.New(code)
	}
	return num(v), nil
}
func utf16len(s string) int { return len(j.CodeUnits(s)) }
func cut(s string, n int) string {
	if utf16len(s) <= n {
		return s
	}
	return j.SliceUTF16(s, 0, n)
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

func trim(s string) string { return j.Trim(s) }
