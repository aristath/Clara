package domains

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExecutionDetachStopsUnstartedRawReplyRetention(t *testing.T) {
	ready, release := make(chan struct{}), make(chan struct{})
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" {
			return nil, errors.New("unavailable tool started a physical action")
		}
		if objectValue(objectValue(args).Get("pending")).Get("completed") != nil {
			close(ready)
			select {
			case <-ctx.Done():
				return nil, context.Cause(ctx)
			case <-release:
			}
		}
		return j.New("active", []any{}), nil
	})
	t.Cleanup(h.Close)
	defer close(release)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "reply-detach-test"))
	if err != nil {
		t.Fatal(err)
	}
	finished := make(chan *j.Object, 1)
	go func() {
		finished <- x.directInvocation("user-1", j.New("command", "invoke", "input", j.New(
			"name", "unknown_builtin", "callId", "call", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "run", "workspace", h.root))))
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	select {
	case <-ready:
	case <-ctx.Done():
		t.Fatal("unstarted tool did not reach its retained reply")
	}
	if err := x.host.Detach(ctx); err != nil {
		t.Fatal("unstarted reply retention ignored owner replacement", err)
	}
	select {
	case reply := <-finished:
		if reply.Get("retryable") != true {
			t.Fatal("interrupted reply did not retain recovery", string(j.Encode(reply)))
		}
	case <-ctx.Done():
		t.Fatal("unstarted reply remained with the replaced owner")
	}
}
