package host

import (
	"bytes"
	"context"
	"errors"
	"io"
	"testing"
	"time"
)

func TestPCMBufferRefillsAfterStarvationAndFlushesAtEnd(t *testing.T) {
	produce := make(chan []byte)
	written := make(chan struct{})
	b := newPCMBuffer(context.Background(), func(ctx context.Context, emit func([]byte) error) (any, error) {
		for {
			var chunk []byte
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case next, ok := <-produce:
				if !ok {
					return "receipt", nil
				}
				chunk = next
			}
			if err := emit(chunk); err != nil {
				return nil, err
			}
			select {
			case written <- struct{}{}:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
	})
	defer b.Close()
	read := make(chan []byte, 1)
	startRead := func() {
		go func() {
			data := make([]byte, speechBufferBytes)
			n, err := b.Read(data)
			if err != nil {
				t.Error(err)
			}
			read <- data[:n]
		}()
	}
	emit := func(chunk []byte) { produce <- chunk; <-written }
	blocked := func() {
		t.Helper()
		select {
		case <-read:
			t.Fatal("playback skipped prefill/refill")
		case <-time.After(20 * time.Millisecond):
		}
	}
	emit(bytes.Repeat([]byte{1}, speechBufferBytes))
	startRead()
	if got := <-read; len(got) != speechBufferBytes {
		t.Fatal(len(got))
	}
	startRead()
	waitUntil(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.filling && b.bytes == 0 })
	emit([]byte{2, 3})
	blocked()
	emit(bytes.Repeat([]byte{4}, speechBufferBytes-2))
	if got := <-read; !bytes.Equal(got, []byte{2, 3}) {
		t.Fatal(got)
	}
	remaining := make([]byte, speechBufferBytes-2)
	if _, err := io.ReadFull(b, remaining); err != nil {
		t.Fatal(err)
	}
	startRead()
	waitUntil(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.filling && b.bytes == 0 })
	emit([]byte{5, 6})
	blocked()
	close(produce)
	if got := <-read; !bytes.Equal(got, []byte{5, 6}) {
		t.Fatal(got)
	}
	if _, err := b.Read(remaining); err != io.EOF {
		t.Fatal(err)
	}
}

func TestPCMBufferEmptyEventsDoNotConsumeMemoryAndFailureWins(t *testing.T) {
	failure := errors.New("generation interrupted")
	b := newPCMBuffer(context.Background(), func(ctx context.Context, emit func([]byte) error) (any, error) {
		for range 10000 {
			if err := emit(nil); err != nil {
				return nil, err
			}
		}
		return nil, nil
	})
	<-b.done
	if len(b.queue) != 0 {
		t.Fatal("empty events accumulated in the PCM queue")
	}
	_ = b.Close()
	b = newPCMBuffer(context.Background(), func(ctx context.Context, emit func([]byte) error) (any, error) {
		if err := emit([]byte{1, 2}); err != nil {
			return nil, err
		}
		return nil, failure
	})
	defer b.Close()
	<-b.done
	if _, err := b.Read(make([]byte, 2)); !errors.Is(err, failure) {
		t.Fatal("generation failure hidden by queued PCM", err)
	}
}
