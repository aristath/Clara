package sounds

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"os/exec"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRenderedSequencePreservesSamplesSilenceChoiceAndTimeline(t *testing.T) {
	q := scope(t)
	catalog := obj(catalogInput(t))
	recordings := arr(catalog.Get("recordings"))
	obj(recordings[1]).Merge(j.New("name", "other", "enabled", true))
	catalog.Set("presets", []any{})
	prepared := obj(call(t, q, "prepare-render", "sequence", "oneOf(laugh,other) pause-1s laugh pause-500ms other", "catalog", catalog, "choices", []any{float64(1), float64(0), float64(0), float64(0)}).Get("result"))
	rendered := obj(call(t, q, "render", "plan", prepared).Get("result"))
	audio, err := base64.StdEncoding.DecodeString(str(rendered.Get("audioBase64")))
	mustTest(t, err)
	decode := func(filename string) []byte {
		t.Helper()
		command := exec.CommandContext(context.Background(), "ffmpeg", "-v", "error", "-xerror", "-i", filepath.Join(str(q.Get("libraryRoot")), "expressions", filename), "-f", "s16le", "-ar", "48000", "-ac", "1", "pipe:1")
		data, err := command.Output()
		mustTest(t, err)
		return data
	}
	first, second := decode("v1-laugh-short-01.opus"), decode("v1-laugh-short-02.opus")
	expected := append([]byte{}, second...)
	expected = append(expected, make([]byte, 48000*2)...)
	expected = append(expected, first...)
	expected = append(expected, make([]byte, 24000*2)...)
	expected = append(expected, second...)
	if len(audio) < 44 || string(audio[:4]) != "RIFF" || string(audio[8:12]) != "WAVE" || int(binary.LittleEndian.Uint32(audio[40:44])) != len(expected) || !bytes.Equal(audio[44:], expected) {
		t.Fatal("render changed sample order, pause length or WAV payload")
	}
	names := []string{"other", "pause-1000ms", "laugh", "pause-500ms", "other"}
	steps := arr(rendered.Get("steps"))
	if len(steps) != len(names) {
		t.Fatal("timeline did not match sequence", steps)
	}
	for index, name := range names {
		if obj(steps[index]).Get("name") != name {
			t.Fatal("timeline reordered a step", index, steps[index])
		}
	}
	if num(rendered.Get("durationSeconds")) != float64(len(expected))/96000 {
		t.Fatal("timeline duration differs from actual samples")
	}
}
