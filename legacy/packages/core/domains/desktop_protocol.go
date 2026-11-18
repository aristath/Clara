package domains

import (
	"bytes"
	"errors"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding/unicode"
)

// Guacamole lengths count Unicode code points, not encoded bytes.
func desktopInstruction(elements ...string) string {
	var text strings.Builder
	for i, element := range elements {
		if i > 0 {
			text.WriteByte(',')
		}
		text.WriteString(strconv.Itoa(utf8.RuneCountInString(element)))
		text.WriteByte('.')
		text.WriteString(element)
	}
	text.WriteByte(';')
	return text.String()
}

type desktopParser struct{ buffer, carry []byte }

func (p *desktopParser) push(data []byte, receive func([]string) error) error {
	data = append(p.carry, data...)
	complete := 0
	for complete < len(data) && utf8.FullRune(data[complete:]) {
		_, size := utf8.DecodeRune(data[complete:])
		complete += size
	}
	decoded, _ := unicode.UTF8.NewDecoder().Bytes(data[:complete])
	p.buffer = append(p.buffer, decoded...)
	p.carry = append(p.carry[:0], data[complete:]...)
	units := 0
	for _, r := range string(p.buffer) {
		units++
		if r > 0xffff {
			units++
		}
	}
	if units > 1024*1024 {
		return errors.New("Guacamole instruction too large")
	}
	consumed, offset := 0, 0
	elements := []string{}
	for offset < len(p.buffer) {
		dot := bytes.IndexByte(p.buffer[offset:], '.')
		if dot < 0 {
			break
		}
		dot += offset
		prefix := p.buffer[offset:dot]
		if len(prefix) < 1 || len(prefix) > 7 {
			return errors.New("Invalid Guacamole length")
		}
		for _, b := range prefix {
			if b < '0' || b > '9' {
				return errors.New("Invalid Guacamole length")
			}
		}
		length, _ := strconv.Atoi(string(prefix))
		if length > 1024*1024 {
			return errors.New("Guacamole element too large")
		}
		end, count := dot+1, 0
		for count < length && end < len(p.buffer) && utf8.FullRune(p.buffer[end:]) {
			_, size := utf8.DecodeRune(p.buffer[end:])
			end += size
			count++
		}
		if count < length || end >= len(p.buffer) {
			break
		}
		delimiter := p.buffer[end]
		if delimiter != ',' && delimiter != ';' {
			return errors.New("Invalid Guacamole delimiter")
		}
		elements = append(elements, string(p.buffer[dot+1:end]))
		offset = end + 1
		if delimiter == ';' {
			if err := receive(elements); err != nil {
				return err
			}
			elements = nil
			consumed = offset
		}
	}
	p.buffer = append(p.buffer[:0], p.buffer[consumed:]...)
	return nil
}
