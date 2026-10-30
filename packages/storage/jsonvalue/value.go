// Package jsonvalue preserves JavaScript JSON property order, numbers and strings.
package jsonvalue

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type Object struct {
	keys   []string
	values map[string]any
}

func obj(v any) *Object { o, _ := v.(*Object); return o }

func New(fields ...any) *Object {
	o := &Object{values: map[string]any{}}
	for i := 0; i < len(fields); i += 2 {
		o.Set(fields[i].(string), fields[i+1])
	}
	return o
}

func (o *Object) Get(k string) any {
	if o == nil {
		return nil
	}
	return o.values[k]
}

func (o *Object) Has(k string) bool {
	if o == nil {
		return false
	}
	_, ok := o.values[k]
	return ok
}

func (o *Object) Set(k string, v any) {
	switch n := v.(type) {
	case int:
		v = float64(n)
	case int64:
		v = float64(n)
	case uint64:
		v = float64(n)
	}
	if !o.Has(k) {
		o.keys = append(o.keys, k)
	}
	o.values[k] = v
}

func (o *Object) Del(k string) {
	if !o.Has(k) {
		return
	}
	delete(o.values, k)
	for i, s := range o.keys {
		if s == k {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
}

func (o *Object) Copy() *Object {
	r := New()
	if o != nil {
		for _, k := range o.Keys() {
			r.Set(k, o.Get(k))
		}
	}
	return r
}

func (o *Object) Without(keys ...string) *Object {
	r := o.Copy()
	for _, k := range keys {
		r.Del(k)
	}
	return r
}

func (o *Object) Merge(other *Object) *Object {
	if other != nil {
		for _, k := range other.Keys() {
			o.Set(k, other.Get(k))
		}
	}
	return o
}

func (o *Object) Ensure(k string) *Object {
	r := obj(o.Get(k))
	if r == nil {
		r = New()
		o.Set(k, r)
	}
	return r
}

func (o *Object) Keys() []string {
	if o == nil {
		return nil
	}
	var ints, other []string
	for _, k := range o.keys {
		n, e := strconv.ParseUint(k, 10, 32)
		if e == nil && n < math.MaxUint32 && strconv.FormatUint(n, 10) == k {
			ints = append(ints, k)
		} else {
			other = append(other, k)
		}
	}
	sort.Slice(ints, func(i, j int) bool {
		a, _ := strconv.ParseUint(ints[i], 10, 32)
		b, _ := strconv.ParseUint(ints[j], 10, 32)
		return a < b
	})
	return append(ints, other...)
}

func (o *Object) Values() []any {
	r := []any{}
	for _, k := range o.Keys() {
		r = append(r, o.Get(k))
	}
	return r
}

func (o *Object) MarshalJSON() ([]byte, error) { return Encode(o), nil }

func Decode(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	v, e := decode(d, b)
	if e != nil {
		return nil, e
	}
	if _, e = d.Token(); e != io.EOF {
		return nil, fmt.Errorf("invalid JSON trailing content")
	}
	return v, nil
}

func rawToken(d *json.Decoder, data []byte) (any, error) {
	start := d.InputOffset()
	t, e := d.Token()
	if e != nil {
		return nil, e
	}
	if _, ok := t.(string); ok {
		raw := data[start:d.InputOffset()]
		i := bytes.IndexByte(raw, '"')
		if i >= 0 {
			return unquote(string(raw[i:])), nil
		}
	}
	if n, ok := t.(json.Number); ok {
		v, e := strconv.ParseFloat(string(n), 64)
		if e != nil && !math.IsInf(v, 0) {
			return nil, e
		}
		return v, nil
	}
	return t, nil
}

func decode(d *json.Decoder, data []byte) (any, error) {
	start := int(d.InputOffset())
	for start < len(data) && strings.ContainsRune(" \r\n\t,:", rune(data[start])) {
		start++
	}
	if start < len(data) && data[start] == '"' {
		var raw json.RawMessage
		if e := d.Decode(&raw); e != nil {
			return nil, e
		}
		return unquote(string(raw)), nil
	}
	t, e := rawToken(d, data)
	if e != nil {
		return nil, e
	}
	switch t {
	case json.Delim('{'):
		o := New()
		for d.More() {
			k, e := rawToken(d, data)
			if e != nil {
				return nil, e
			}
			v, e := decode(d, data)
			if e != nil {
				return nil, e
			}
			o.Set(k.(string), v)
		}
		_, e = d.Token()
		return o, e
	case json.Delim('['):
		a := []any{}
		for d.More() {
			v, e := decode(d, data)
			if e != nil {
				return nil, e
			}
			a = append(a, v)
		}
		_, e = d.Token()
		return a, e
	}
	return t, nil
}

func Quote(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	start := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c >= 32 && c != '"' && c != '\\' && !(c == 0xed && i+2 < len(s) && s[i+1] >= 0xa0 && s[i+1] <= 0xbf && s[i+2]&0xc0 == 0x80) {
			i++
			continue
		}
		b.WriteString(s[start:i])
		r, n := Rune(s[i:])
		i += n
		start = i
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 32 || (r >= 0xd800 && r <= 0xdfff) {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteString(s[start:])
	b.WriteByte('"')
	return b.String()
}

// String applies JavaScript-style string coercion to a decoded JSON value.
func String(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case string:
		return x
	case *Object:
		return "[object Object]"
	case []any:
		parts := make([]string, len(x))
		for i, value := range x {
			if value != nil {
				parts[i] = String(value)
			}
		}
		return strings.Join(parts, ",")
	}
	return string(Encode(v))
}

func Encode(v any) []byte { var b strings.Builder; encode(&b, v); return []byte(b.String()) }

func encode(b *strings.Builder, v any) {
	switch x := v.(type) {
	case *Object:
		if x == nil {
			b.WriteString("null")
			return
		}
		b.WriteByte('{')
		for i, k := range x.Keys() {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(Quote(k))
			b.WriteByte(':')
			encode(b, x.Get(k))
		}
		b.WriteByte('}')
	case []any:
		b.WriteByte('[')
		for i, v := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			encode(b, v)
		}
		b.WriteByte(']')
	case string:
		b.WriteString(Quote(x))
	case float64:
		if math.IsInf(x, 0) || math.IsNaN(x) {
			b.WriteString("null")
		} else if x == 0 {
			b.WriteByte('0')
		} else if math.Abs(x) >= 1e-6 && math.Abs(x) < 1e21 {
			b.WriteString(strconv.FormatFloat(x, 'f', -1, 64))
		} else {
			s := strconv.FormatFloat(x, 'e', -1, 64)
			s = strings.ReplaceAll(s, "e-0", "e-")
			s = strings.ReplaceAll(s, "e+0", "e+")
			b.WriteString(s)
		}
	case int:
		b.WriteString(strconv.Itoa(x))
	case int64:
		b.WriteString(strconv.FormatInt(x, 10))
	case bool:
		if x {
			b.WriteString("true")
		} else {
			b.WriteString("false")
		}
	case nil:
		b.WriteString("null")
	default:
		panic(fmt.Sprintf("unsupported JSON value %T", v))
	}
}

func Clone(v any) any {
	switch value := v.(type) {
	case *Object:
		if value == nil {
			return (*Object)(nil)
		}
		out := New()
		for _, k := range value.Keys() {
			out.Set(k, Clone(value.Get(k)))
		}
		return out
	case []any:
		out := make([]any, len(value))
		for i, v := range value {
			out[i] = Clone(v)
		}
		return out
	default:
		return v
	}
}

// UTF8 encodes an internal JavaScript string for text files and hashing, replacing
// each unmatched UTF-16 surrogate as Node's UTF-8 encoder does.
func UTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	for len(s) > 0 {
		r, n := Rune(s)
		s = s[n:]
		if r >= 0xd800 && r <= 0xdfff {
			r = utf8.RuneError
		}
		b.WriteRune(r)
	}
	return b.String()
}

func Rune(s string) (rune, int) {
	if len(s) >= 3 && s[0] == 0xed && s[1] >= 0xa0 && s[1] <= 0xbf && s[2]&0xc0 == 0x80 {
		return rune(s[0]&15)<<12 | rune(s[1]&63)<<6 | rune(s[2]&63), 3
	}
	return utf8.DecodeRuneInString(s)
}

func AppendRune(b []byte, r rune) []byte {
	if r >= 0xd800 && r <= 0xdfff {
		return append(b, byte(0xe0|r>>12), byte(0x80|(r>>6)&63), byte(0x80|r&63))
	}
	return utf8.AppendRune(b, r)
}

func unquote(s string) string {
	if !strings.ContainsRune(s, '\\') {
		return s[1 : len(s)-1]
	}
	var b []byte
	for i := 1; i < len(s)-1; {
		if s[i] != '\\' {
			b = append(b, s[i])
			i++
			continue
		}
		i++
		c := s[i]
		i++
		switch c {
		case 'u':
			n, _ := strconv.ParseUint(s[i:i+4], 16, 16)
			i += 4
			r := rune(n)
			if r >= 0xd800 && r <= 0xdbff && i+6 <= len(s)-1 && s[i:i+2] == `\u` {
				low, _ := strconv.ParseUint(s[i+2:i+6], 16, 16)
				if low >= 0xdc00 && low <= 0xdfff {
					r = utf16.DecodeRune(r, rune(low))
					i += 6
				}
			}
			b = AppendRune(b, r)
		case 'b':
			b = append(b, '\b')
		case 'f':
			b = append(b, '\f')
		case 'n':
			b = append(b, '\n')
		case 'r':
			b = append(b, '\r')
		case 't':
			b = append(b, '\t')
		default:
			b = append(b, c)
		}
	}
	return string(b)
}
