package jsonvalue

import (
	"encoding/base64"
	"strings"
)

// DecodeBase64 matches Buffer.from(value, "base64"): either alphabet, optional
// padding and ignored non-alphabet bytes. An incomplete final sextet is ignored.
func DecodeBase64(value string) []byte {
	var clean strings.Builder
	// Node decodes the low byte of each UTF-16 unit, including understood
	// non-ASCII representations and surrogate units that become padding.
	for _, unit := range CodeUnits(value) {
		c := byte(unit)
		if c == '=' {
			break
		}
		switch c {
		case '-':
			c = '+'
		case '_':
			c = '/'
		}
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' {
			clean.WriteByte(c)
		}
	}
	decoded, _ := base64.RawStdEncoding.DecodeString(clean.String())
	return decoded
}
