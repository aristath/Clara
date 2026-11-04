package host

import (
	"context"
	"fmt"
	"io"
)

// SpeechMedia keeps prefill, PCM and incremental Opus encoding native. Only the
// requested container bytes cross Core's authenticated HTTP boundary.
func (r *Runtime) SpeechMedia(ctx context.Context, input any, output io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := r.command(ctx, r.config.FFmpeg, "-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "64k", "-f", "ogg", "-flush_packets", "1", "-page_duration", "200000", "pipe:1")
	cmd.Stdout = output
	diagnostic := &tailOutput{limit: 1000}
	cmd.Stderr = diagnostic
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		stdin.Close()
		return err
	}
	pcm := newPCMBuffer(ctx, func(ctx context.Context, emit func([]byte) error) (any, error) { return r.Speech(ctx, input, emit) })
	defer pcm.Close()
	copied := make(chan error, 1)
	go func() {
		_, err := io.Copy(stdin, pcm)
		_ = stdin.Close()
		if err != nil {
			cancel()
		}
		copied <- err
	}()
	err = cmd.Wait()
	cancel()
	copyErr := <-copied
	_, producerErr := pcm.Result()
	if producerErr != nil {
		return producerErr
	}
	if copyErr != nil {
		return copyErr
	}
	if err != nil {
		return fmt.Errorf("Speech encoding failed: %s", diagnostic.String())
	}
	return nil
}
