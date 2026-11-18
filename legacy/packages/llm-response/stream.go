package response

import (
	"bufio"
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"strings"
)

// ReadSSE reads incrementally, including CR, LF, CRLF and multiline data. It has
// no Scanner token ceiling and holds only the current event.
func ReadSSE(ctx context.Context, input io.Reader, emit func(*Object) error) error {
	reader := bufio.NewReader(input)
	var data []string
	done := false
	finished := map[float64]bool{}
	firstLine := true
	skipLF := false
	dispatch := func() error {
		if len(data) == 0 {
			return nil
		}
		raw := strings.Join(data, "\n")
		data = nil
		if strings.HasPrefix(raw, "[DONE]") {
			done = true
			return nil
		}
		if done {
			return nil
		}
		value, err := j.Decode([]byte(raw))
		if err != nil {
			return err
		}
		chunk := obj(value)
		if chunk == nil {
			return errors.New("Model stream event must be a JSON object")
		}
		if detail := chunk.Get("error"); truth(detail) {
			return providerError(0, nil, j.Encode(chunk))
		}
		for _, choice := range arr(chunk.Get("choices")) {
			choice := obj(choice)
			index := num(choice.Get("index"))
			if !finite(index) {
				index = 0
			}
			if !finished[index] {
				finished[index] = truth(choice.Get("finish_reason"))
			}
		}
		return emit(chunk)
	}
	var line strings.Builder
	consume := func() error {
		value := line.String()
		line.Reset()
		if firstLine {
			value = strings.TrimPrefix(value, "\ufeff")
			firstLine = false
		}
		if value == "" {
			return dispatch()
		}
		if strings.HasPrefix(value, ":") {
			return nil
		}
		field, content, _ := strings.Cut(value, ":")
		content = strings.TrimPrefix(content, " ")
		switch field {
		case "data":
			data = append(data, content)
		}
		return nil
	}
	for {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		b, err := reader.ReadByte()
		if err != nil {
			if err != io.EOF {
				return err
			}
			if line.Len() > 0 {
				if err := consume(); err != nil {
					return err
				}
			}
			if len(data) > 0 {
				return io.ErrUnexpectedEOF
			}
			if !done {
				if len(finished) == 0 {
					return io.ErrUnexpectedEOF
				}
				for _, complete := range finished {
					if !complete {
						return io.ErrUnexpectedEOF
					}
				}
			}
			return nil
		}
		if skipLF {
			skipLF = false
			if b == '\n' {
				continue
			}
		}
		if b == '\r' || b == '\n' {
			if err := consume(); err != nil {
				return err
			}
			skipLF = b == '\r'
		} else {
			line.WriteByte(b)
		}
	}
}
