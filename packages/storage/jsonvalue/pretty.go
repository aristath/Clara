package jsonvalue

import (
	"bytes"
	"encoding/json"
)

// Pretty indents the ordered JavaScript JSON representation without changing
// property order, Unicode spelling, number formatting or literal HTML characters.
func Pretty(value any) []byte {
	var out bytes.Buffer
	_ = json.Indent(&out, Encode(value), "", "  ")
	return out.Bytes()
}
