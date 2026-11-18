package lighting

import (
	"context"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"sync"
	"sync/atomic"
	"testing"
)

type fakeWorld struct {
	mu     sync.Mutex
	colors Frame
	writes []Frame
}
type fakeDevice struct {
	world  *fakeWorld
	ctx    context.Context
	closed atomic.Bool
}

func (d *fakeDevice) Close()         { d.closed.Store(true) }
func (d *fakeDevice) Prepare() error { return d.ctx.Err() }
func (d *fakeDevice) Read() (Frame, error) {
	d.world.mu.Lock()
	defer d.world.mu.Unlock()
	if err := d.ctx.Err(); err != nil {
		return nil, err
	}
	return append(Frame{}, d.world.colors...), nil
}
func (d *fakeDevice) Write(colors Frame) error {
	d.world.mu.Lock()
	defer d.world.mu.Unlock()
	if err := d.ctx.Err(); err != nil {
		return err
	}
	d.world.colors = append(Frame{}, colors...)
	d.world.writes = append(d.world.writes, append(Frame{}, colors...))
	return nil
}
func testController(t *testing.T) (*Controller, *fakeWorld) {
	t.Helper()
	world := &fakeWorld{colors: expandColors([]any{"800000", "000080"})}
	c := NewController(context.Background(), "test-"+t.Name())
	c.connect = func(ctx context.Context) (LightingDevice, error) { return &fakeDevice{world: world, ctx: ctx}, nil }
	t.Cleanup(c.Shutdown)
	return c, world
}
func TestControllerConcurrentSnapshotsReplacementAndReceiptReplay(t *testing.T) {
	c, world := testController(t)
	compiled := setAnimation(j.New("color", "ffffff", "target", "top"))
	var readers sync.WaitGroup
	readers.Add(1)
	done := make(chan struct{})
	go func() {
		defer readers.Done()
		for {
			select {
			case <-done:
				return
			default:
				j.Encode(c.State())
				j.Encode(c.Playback())
			}
		}
	}()
	defer func() { close(done); readers.Wait() }()
	for i := 1; i <= 8; i++ {
		plan, err := c.Prepare(context.Background(), fmt.Sprint(i), float64(i), compiled)
		require(t, err)
		_, err = c.Commit(context.Background(), plan)
		require(t, err)
		_, err = c.Wait(context.Background(), plan)
		require(t, err)
		world.mu.Lock()
		count := len(world.writes)
		world.mu.Unlock()
		_, err = c.Commit(context.Background(), plan)
		require(t, err)
		world.mu.Lock()
		after := len(world.writes)
		world.mu.Unlock()
		if count != after {
			t.Fatal("lost receipt replay rewrote an already completed animation")
		}
	}
	world.mu.Lock()
	defer world.mu.Unlock()
	for _, frame := range world.writes {
		for _, color := range frame[12:] {
			if color != "000080" {
				t.Fatal("other fan changed")
			}
		}
	}
}
func TestInvalidPreparedCommandDoesNotReplaceAcceptedPlayback(t *testing.T) {
	c, _ := testController(t)
	compiled := setAnimation(j.New("color", "ffffff", "transition_ms", 10000))
	p, err := c.Prepare(context.Background(), "accepted", 1, compiled)
	require(t, err)
	_, err = c.Commit(context.Background(), p)
	require(t, err)
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("invalid program admitted")
			}
		}()
		_, _ = c.Prepare(context.Background(), "invalid", 2, j.New("animation", nil))
	}()
	if c.Playback().Get("playing") != true || c.State().Get("id") != "accepted" {
		t.Fatal("invalid input canceled accepted playback")
	}
}
