package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestRejectsMalformedRequestsBeforeOpeningAudio(t *testing.T) {
	for _, input := range []string{
		`{}`, `{"path":"audio.wav","unknown":true}`, `{"path":"audio.wav"} {}`,
		`{"path":"audio.wav","options":{"unknown":true}}`, strings.Repeat(" ", 65537),
	} {
		t.Run(input[:min(len(input), 60)], func(t *testing.T) {
			var output bytes.Buffer
			err := run(t.Context(), "../../../../data/audio.json", strings.NewReader(input), &output)
			if err == nil || output.Len() != 0 {
				t.Fatalf("unexpected response: %v %s", err, output.String())
			}
		})
	}
}
