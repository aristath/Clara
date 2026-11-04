package host

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	j "github.com/aristath/go-storage/jsonvalue"
)

var base64Pattern = regexp.MustCompile(`^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$`)

func prefix(value string, units int) string {
	runes := utf16.Encode([]rune(value))
	if len(runes) > units {
		runes = runes[:units]
	}
	return string(utf16.Decode(runes))
}

// Speech submits generation once and processes PCM as the service emits it.
// The consumer controls backpressure and cancellation; a lost stream is not replayed.
func (r *Runtime) Speech(ctx context.Context, input any, emit func([]byte) error) (*j.Object, error) {
	timeout := r.config.SpeechTimeoutMS
	if timeout < 1 || timeout > 900000 {
		return nil, errors.New("runtime.json media.ttsTimeoutMs must be an integer from 1 to 900000")
	}
	response, close, err := serviceRequest(ctx, time.Duration(timeout)*time.Millisecond, "POST", strings.TrimRight(r.config.SpeechURL, "/")+"/v1/audio/speech/stream", input)
	defer close()
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 2000))
		return nil, fmt.Errorf("Speech backend HTTP %d: %s", response.StatusCode, prefix(string(body), 500))
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), "application/x-ndjson") {
		return nil, errors.New("Speech backend returned an unexpected audio format")
	}
	var metadata *j.Object
	size := 0
	lines := bufio.NewScanner(response.Body)
	// A JSON line is limited in UTF-16 units by the existing service contract.
	// This byte ceiling still admits every UTF-8 spelling within that limit.
	lines.Buffer(make([]byte, 4096), 4*64*1024+1)
	firstLine := true
	for lines.Scan() {
		line := lines.Bytes()
		if firstLine {
			line = bytes.TrimPrefix(line, []byte{0xef, 0xbb, 0xbf})
			firstLine = false
		}
		if !utf8.Valid(line) {
			return nil, errors.New("Speech stream contains invalid UTF-8")
		}
		if j.Trim(string(line)) == "" {
			continue
		}
		if len(utf16.Encode([]rune(string(line)))) > 64*1024 {
			return nil, errors.New("Speech event exceeds 64 KiB")
		}
		if metadata != nil {
			return nil, errors.New("Speech stream continued after completion")
		}
		value, err := decode(line)
		if err != nil {
			return nil, err
		}
		item := object(value)
		if item == nil {
			return nil, errors.New("Invalid speech audio event")
		}
		if item.Get("type") == "error" {
			message := "undefined"
			if item.Has("error") {
				message = j.String(item.Get("error"))
			}
			return nil, fmt.Errorf("CPU speech failed: %s", prefix(message, 500))
		}
		if item.Get("type") == "done" {
			metadata = object(item.Get("metadata"))
			if metadata == nil || metadata.Get("device") != "cpu" {
				return nil, errors.New("Invalid speech completion metadata")
			}
			rate, ok := number(metadata.Get("sample_rate"))
			if !ok || rate != 24000 {
				return nil, errors.New("Invalid speech completion metadata")
			}
			metadata.Set("sample_rate", rate)
			continue
		}
		pcm, ok := item.Get("pcm").(string)
		if item.Get("type") != "audio" || !ok || !base64Pattern.MatchString(pcm) {
			return nil, errors.New("Invalid speech audio event")
		}
		audio, err := base64.StdEncoding.DecodeString(pcm)
		if err != nil {
			return nil, errors.New("Invalid speech audio event")
		}
		size += len(audio)
		if size > 32*1024*1024-44 {
			return nil, errors.New("Speech backend audio exceeds 32 MiB")
		}
		if err = emit(audio); err != nil {
			return nil, err
		}
	}
	if err = lines.Err(); err != nil {
		if errors.Is(err, bufio.ErrTooLong) {
			return nil, errors.New("Speech event exceeds 64 KiB")
		}
		return nil, err
	}
	if metadata == nil || size == 0 || size%2 != 0 {
		return nil, errors.New("Speech stream ended without complete audio and receipt")
	}
	return metadata, nil
}
