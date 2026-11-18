package host

import (
	"context"
	"encoding/base64"
	"errors"

	transcription "github.com/aristath/go-audio-transcription"
)

// A recipe can supply a bounded, self-contained clone reference. PCM stays in
// its native execution owner and uses the existing mono 16-bit WAV encoder.
func (r *Runtime) SpeechReferenceWAV(ctx context.Context, input any) (string, error) {
	pcm := []byte{}
	_, err := r.Speech(ctx, input, func(chunk []byte) error {
		if len(chunk) > 24000*2*30-len(pcm) {
			return errors.New("Clone reference must be at most 30 seconds")
		}
		pcm = append(pcm, chunk...)
		return nil
	})
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(append(transcription.PCMHeader(len(pcm), 24000), pcm...)), nil
}
