package host

import (
	"context"
	"io"
	"sync"
)

const speechBufferBytes = 24000 * 2 * 3 / 2

// pcmBuffer matches the existing 1.5-second prefill/refill behavior. It applies
// byte-based backpressure without losing PCM or buffering a complete utterance.
type pcmBuffer struct {
	ctx                    context.Context
	cancel                 context.CancelFunc
	mu                     sync.Mutex
	changed                *sync.Cond
	queue                  [][]byte
	bytes                  int
	filling, ended, closed bool
	err                    error
	metadata               any
	done                   chan struct{}
}

func newPCMBuffer(ctx context.Context, produce func(context.Context, func([]byte) error) (any, error)) *pcmBuffer {
	ctx, cancel := context.WithCancel(ctx)
	b := &pcmBuffer{ctx: ctx, cancel: cancel, filling: true, done: make(chan struct{})}
	b.changed = sync.NewCond(&b.mu)
	stop := context.AfterFunc(ctx, func() { b.mu.Lock(); b.changed.Broadcast(); b.mu.Unlock() })
	go func() {
		defer close(b.done)
		defer stop()
		metadata, err := produce(ctx, func(chunk []byte) error {
			b.mu.Lock()
			defer b.mu.Unlock()
			for b.bytes >= speechBufferBytes*2 && !b.closed && ctx.Err() == nil {
				b.changed.Wait()
			}
			if b.closed {
				return io.ErrClosedPipe
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if len(chunk) == 0 {
				return nil
			}
			b.queue = append(b.queue, chunk)
			b.bytes += len(chunk)
			b.changed.Broadcast()
			return nil
		})
		b.mu.Lock()
		b.metadata = metadata
		b.err = err
		b.ended = true
		b.changed.Broadcast()
		b.mu.Unlock()
	}()
	return b
}
func (b *pcmBuffer) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(p) == 0 {
		return 0, nil
	}
	if b.bytes == 0 {
		b.filling = true
	}
	for !b.ended && !b.closed && b.ctx.Err() == nil && ((b.filling && b.bytes < speechBufferBytes) || b.bytes == 0) {
		b.changed.Wait()
	}
	if b.closed {
		return 0, io.ErrClosedPipe
	}
	if err := b.ctx.Err(); err != nil {
		return 0, err
	}
	if b.err != nil {
		return 0, b.err
	}
	if len(b.queue) == 0 {
		return 0, io.EOF
	}
	b.filling = false
	n := copy(p, b.queue[0])
	b.queue[0] = b.queue[0][n:]
	b.bytes -= n
	if len(b.queue[0]) == 0 {
		b.queue[0] = nil
		b.queue = b.queue[1:]
	}
	b.changed.Broadcast()
	return n, nil
}
func (b *pcmBuffer) Close() error {
	b.mu.Lock()
	b.closed = true
	b.queue = nil
	b.bytes = 0
	b.changed.Broadcast()
	b.mu.Unlock()
	b.cancel()
	<-b.done
	return nil
}
func (b *pcmBuffer) Result() (any, error) {
	<-b.done
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.metadata, b.err
}
