// Map codecs preserve the existing unordered record format. Ordered persisted
// values continue to use Encode and Decode.
package jsonvalue

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strings"
)

func Marshal(v any, pretty bool) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if pretty {
		e.SetIndent("", "  ")
	}
	err := e.Encode(v)
	return bytes.TrimSuffix(b.Bytes(), []byte{'\n'}), err
}

func MapText(v any) string {
	b, _ := Marshal(v, false)
	// encoding/json escapes these two separators; JSON.stringify keeps them literal.
	// Walk escape pairs so a literal "\\u2028" in user text stays escaped text.
	var result strings.Builder
	for i := 0; i < len(b); i++ {
		if b[i] == '\\' && i+1 < len(b) {
			if i+6 <= len(b) && (string(b[i:i+6]) == "\\u2028" || string(b[i:i+6]) == "\\u2029") {
				if b[i+5] == '8' {
					result.WriteRune('\u2028')
				} else {
					result.WriteRune('\u2029')
				}
				i += 5
				continue
			}
			result.WriteByte(b[i])
			i++
		}
		result.WriteByte(b[i])
	}
	return result.String()
}

var ErrMultipleValues = errors.New("expected one JSON value")

func Unmarshal(b []byte, v any) error        { return unmarshal(b, v, false) }
func UnmarshalNumbers(b []byte, v any) error { return unmarshal(b, v, true) }
func unmarshal(b []byte, v any, numbers bool) error {
	d := json.NewDecoder(bytes.NewReader(b))
	if numbers {
		d.UseNumber()
	}
	if err := d.Decode(v); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return ErrMultipleValues
	}
	return nil
}

func CloneMap(v any) any {
	b, _ := Marshal(v, false)
	var out any
	_ = Unmarshal(b, &out)
	return out
}

func Trim(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return strings.ContainsRune("\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff", r)
	})
}
func SafeInteger(v any) bool {
	n, ok := v.(float64)
	return ok && !math.IsNaN(n) && !math.IsInf(n, 0) && math.Trunc(n) == n && math.Abs(n) <= 9007199254740991
}
