package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExecutionDetachStopsObservationAfterUserCancellation(t *testing.T) {
	for _, physical := range []bool{true, false} {
		t.Run(map[bool]string{true: "physical", false: "publication"}[physical], func(t *testing.T) {
			ready, release := make(chan struct{}), make(chan struct{})
			var signal sync.Once
			var starts, cancellations atomic.Int32
			h := New(t.TempDir(), "", "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "domainObservations" && q.Get("lookupCall") == nil {
					return j.New("active", []any{}), nil
				}
				if physical && action == "jobProvider" {
					switch q.Get("command") {
					case "start":
						starts.Add(1)
						return j.New("host", "detach-test", "status", "running"), nil
					case "cancel":
						cancellations.Add(1)
						signal.Do(func() { close(ready) })
						return j.New("host", "detach-test", "status", "running"), nil
					case "status":
						if starts.Load() == 0 {
							return j.New("host", "detach-test", "status", "missing"), nil
						}
						if cancellations.Load() == 0 {
							return j.New("host", "detach-test", "status", "running"), nil
						}
					}
				} else if !physical && action == "domainObservations" {
					signal.Do(func() { close(ready) })
				} else {
					return nil, errors.New("unexpected callback")
				}
				select {
				case <-ctx.Done():
					return nil, context.Cause(ctx)
				case <-release:
					return j.New("host", "detach-test", "status", "done", "value", "Original output", "active", []any{}), nil
				}
			})
			t.Cleanup(h.Close)
			defer close(release) // A failed assertion must also release the fixture.
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "detach-test"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			finished := make(chan error, 1)
			job := j.New("id", "held", "callId", "held", "name", "run_shell", "owner", j.New("userId", "user-1", "runId", "run"))
			go func() {
				_, err := profile.RunDirect(context.Background(), "held", func(ctx context.Context) (any, error) {
					if physical {
						// Cancel only once the physical invocation is accepted.
						return x.waitProvider(ctx, job, "held", j.New("job", job))
					}
					return x.invokeToolReply(ctx, job, false)
				})
				finished <- err
			}()
			deadline := time.After(2 * time.Second)
			for physical && starts.Load() == 0 {
				select {
				case <-deadline:
					t.Fatal("physical invocation was not accepted")
				case <-time.After(time.Millisecond):
				}
			}
			if !physical {
				select {
				case <-ready:
				case <-deadline:
					t.Fatal("publication observer did not start")
				}
			}
			if _, err := profile.CancelDirect(context.Background(), "held", context.Canceled, nil); err != nil {
				t.Fatal(err)
			}
			select {
			case <-ready:
			case <-deadline:
				t.Fatal("user cancellation did not reach the accepted invocation")
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if err := x.host.Detach(ctx); err != nil {
				t.Fatal("Go replacement waited for a cancelled job's physical outcome", err)
			}
			if err := <-finished; !errors.Is(err, conversations.ErrJobDetached) {
				t.Fatal("replacement lost its observation-only cause", err)
			}
			if physical && (starts.Load() != 1 || cancellations.Load() != 1) {
				t.Fatal("replacement repeated execution or user cancellation", starts.Load(), cancellations.Load())
			}
		})
	}
}

func TestExecutionDetachStopsRawPreparationAfterUserCancellation(t *testing.T) {
	ready, release := make(chan struct{}), make(chan struct{})
	var lookups atomic.Int32
	h := New(t.TempDir(), "", "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" {
			return nil, errors.New("preparation started a physical action")
		}
		if objectValue(args).Get("lookupCall") != nil && lookups.Add(1) == 2 {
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
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "detach-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	finished := make(chan *j.Object, 1)
	go func() {
		finished <- x.directInvocation("user-1", j.New("command", "invoke", "input", j.New(
			"name", "read_file", "callId", "call", "owner", j.New("userId", "user-1", "runId", "run"))))
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	select {
	case <-ready:
	case <-ctx.Done():
		t.Fatal("raw invocation did not reach its preparation observer")
	}
	if _, err := profile.CancelDirect(ctx, "run:call", context.Canceled, nil); err != nil {
		t.Fatal(err)
	}
	if err := x.host.Detach(ctx); err != nil {
		t.Fatal("Go replacement waited for raw preparation after user cancellation", err)
	}
	select {
	case <-finished:
	case <-ctx.Done():
		t.Fatal("raw caller remained trapped with the replaced owner")
	}
}

func TestExecutionDetachStopsRegistryPublicationAfterUserCancellation(t *testing.T) {
	for _, stage := range []string{"lookup", "accepted-write"} {
		t.Run(stage, func(t *testing.T) {
			ready, release := make(chan struct{}), make(chan struct{})
			var lookups atomic.Int32
			var signal sync.Once
			app, _ := filepath.Abs("../../..")
			root := t.TempDir()
			h := New(root, app, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action != "domainObservations" {
					return nil, errors.New("unexpected physical callback")
				}
				blocked := stage == "lookup" && q.Get("lookupCall") != nil && lookups.Add(1) == 2 ||
					stage == "accepted-write" && objectValue(q.Get("pending")).Get("completed") != nil
				if blocked {
					signal.Do(func() { close(ready) })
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
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "detach-test"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			finished := make(chan error, 1)
			path := filepath.Join(root, "accepted.txt")
			job := j.New("id", "held", "callId", "call", "name", "write_file", "args", j.New("path", path, "content", "Accepted once", "append", true),
				"owner", j.New("userId", "user-1", "runId", "run", "profile", "playbooks", "workspace", root))
			go func() {
				_, err := profile.RunDirect(context.Background(), "held", func(ctx context.Context) (any, error) { return x.invokeToolReply(ctx, job, false) })
				finished <- err
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			select {
			case <-ready:
			case <-ctx.Done():
				t.Fatal("registry did not reach its retained observation", stage)
			}
			if _, err := profile.CancelDirect(ctx, "held", context.Canceled, nil); err != nil {
				t.Fatal(err)
			}
			if err := x.host.Detach(ctx); err != nil {
				t.Fatal("registry ignored owner replacement while retaining publication", err)
			}
			if err := <-finished; !errors.Is(err, conversations.ErrJobDetached) {
				t.Fatal("registry lost its observation-only replacement cause", err)
			}
			if stage == "accepted-write" {
				data, err := os.ReadFile(path)
				if err != nil || string(data) != "Accepted once" {
					t.Fatal("replacement discarded or repeated the accepted write", string(data), err)
				}
			}
		})
	}
}

func TestExecutionDetachStopsAResultAcknowledgementObserver(t *testing.T) {
	ready, release := make(chan struct{}), make(chan struct{})
	retained := j.New("domain", "tool-invoke", "callId", "run:call", "user", "user-1", "toolInvocation", j.New("user", "user-1", "name", "chat_read_file"), "completed", j.New("result", "Accepted once"))
	h := New(t.TempDir(), "", "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" {
			if q.Get("settled") == "run:call" {
				retained = nil
			}
			active := []any{}
			if retained != nil {
				active = append(active, retained)
			}
			return j.New("active", active), nil
		}
		if action != "jobProvider" || q.Get("command") != "list" {
			return nil, errors.New("acknowledgement started an action")
		}
		close(ready)
		select {
		case <-ctx.Done():
			return nil, context.Cause(ctx)
		case <-release:
			return j.New("host", "detach-test", "calls", []any{}), nil
		}
	})
	t.Cleanup(h.Close)
	defer close(release)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "detach-test"))
	if err != nil {
		t.Fatal(err)
	}
	finished := make(chan *j.Object, 1)
	go func() {
		finished <- x.directInvocation("user-1", j.New("command", "ack-invoke", "input", j.New("name", "chat_read_file", "callId", "call", "owner", j.New("userId", "user-1", "runId", "run"))))
	}()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	select {
	case <-ready:
	case <-ctx.Done():
		t.Fatal("acknowledgement did not reach its retained provider handles")
	}
	if err := x.host.Detach(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-finished:
		if reply.Get("retryable") != true {
			t.Fatal("interrupted acknowledgement did not retain recovery", string(j.Encode(reply)))
		}
	case <-ctx.Done():
		t.Fatal("acknowledgement stayed with the replaced owner")
	}
}
