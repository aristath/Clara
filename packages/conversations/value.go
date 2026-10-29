package conversations

// Objects preserve JavaScript property order: action source hashes and queued
// content refer to JSON.stringify output, so sorting keys changes behavior.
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

func New(fields ...any) *Object {
	o := &Object{values: map[string]any{}}
	for i := 0; i < len(fields); i += 2 {
		o.Set(fields[i].(string), fields[i+1])
	}
	return o
}
func obj(v any) *Object { o, _ := v.(*Object); return o }
func arr(v any) []any   { a, _ := v.([]any); return a }
func str(v any) string  { s, _ := v.(string); return s }
func num(v any) float64 { n, _ := v.(float64); return n }

// Revision comparisons use JavaScript strict equality, not numeric coercion.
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
func quote(s string) string {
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
		r, n := wtfRune(s[i:])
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
			b.WriteString(quote(k))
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
		b.WriteString(quote(x))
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
func clone(v any) any {
	switch value := v.(type) {
	case *Object:
		if value == nil {
			return (*Object)(nil)
		}
		out := New()
		for _, k := range value.Keys() {
			out.Set(k, clone(value.Get(k)))
		}
		return out
	case []any:
		out := make([]any, len(value))
		for i, v := range value {
			out[i] = clone(v)
		}
		return out
	default:
		return v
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

// JavaScript strings can contain unmatched UTF-16 surrogates (for example after
// slicing a JSON preview). WTF-8 preserves them inside Go until JSON encoding.
func wtfRune(s string) (rune, int) {
	if len(s) >= 3 && s[0] == 0xed && s[1] >= 0xa0 && s[1] <= 0xbf && s[2]&0xc0 == 0x80 {
		return rune(s[0]&15)<<12 | rune(s[1]&63)<<6 | rune(s[2]&63), 3
	}
	return utf8.DecodeRuneInString(s)
}
func appendRune(b []byte, r rune) []byte {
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
			b = appendRune(b, r)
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
