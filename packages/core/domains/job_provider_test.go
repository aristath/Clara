package domains

import (
	"context"
	"errors"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobProviderPreservesShutdownAsDistinctFromUserCancellation(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(map[bool]string{false: "user", true: "shutdown"}[shutdown], func(t *testing.T) {
			ctx, cancel := context.WithCancelCause(context.Background())
			defer cancel(nil)
			starts, stops := 0, 0
			h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "domainObservations" {
					return j.New("active", []any{}), nil
				}
				if action != "jobProvider" || user != "user-1" {
					return nil, errors.New("unexpected physical callback")
				}
				q := objectValue(args)
				switch q.Get("command") {
				case "status":
					return j.New("host", "test-provider", "status", "missing"), nil
				case "start":
					starts++
					if shutdown {
						cancel(conversations.ErrJobShutdown)
					} else {
						cancel(context.Canceled)
					}
					return j.New("host", "test-provider", "status", "running"), nil
				case "cancel":
					stops++
					if q.Get("shutdown") != shutdown {
						t.Fatal("physical cancellation lost its shutdown cause", string(j.Encode(q)))
					}
					return j.New("host", "test-provider", "status", "done", "receipt", "original", "value", "Saved output"), nil
				default:
					return nil, errors.New("unexpected physical operation")
				}
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "test-provider"))
			if err != nil {
				t.Fatal(err)
			}
			job := j.New("id", "original", "owner", j.New("userId", "user-1"))
			reply, err := x.waitProvider(ctx, job, "tool-effect:tool-playbook:0", j.New("job", job))
			if err != nil || reply.Get("value") != "Saved output" || starts != 1 || stops != 1 {
				t.Fatal("cancellation lost or repeated accepted output", string(j.Encode(reply)), err, starts, stops)
			}
		})
	}
}

// Physical observations can legitimately report "not ready". That response is
// not an accepted completion and must not freeze the next observation forever.
func TestJobProviderDeferredObservationCanAdvance(t *testing.T) {
	for _, operation := range []string{"poll", "deliver"} {
		t.Run(operation, func(t *testing.T) {
			var retained *j.Object
			starts, acknowledgements := 0, 0
			h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "domainObservations" {
					return j.New("active", []any{}), nil
				}
				if action != "jobProvider" || user != "user-1" {
					return nil, errors.New("unexpected physical callback")
				}
				q := objectValue(args)
				switch q.Get("command") {
				case "start":
					if retained == nil {
						starts++
						var value any
						if operation == "deliver" {
							value = starts > 1
						} else if starts > 1 {
							value = j.New("ok", true, "text", "Finished on the next observation")
						}
						retained = j.New("status", "done", "receipt", starts, "value", value)
					}
				case "ack":
					if retained != nil && q.Get("receipt") == retained.Get("receipt") {
						acknowledgements++
						retained = nil
					}
				case "status":
				default:
					return nil, errors.New("unexpected physical operation")
				}
				if retained == nil {
					return j.New("host", "test-provider", "status", "missing"), nil
				}
				return retained.Copy().Merge(j.New("host", "test-provider")), nil
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "test-provider"))
			if err != nil {
				t.Fatal(err)
			}
			job := j.New("id", "original", "owner", j.New("userId", "user-1"))
			first, err := x.media(context.Background(), job, operation)
			if err != nil || operation == "poll" && first != nil || operation == "deliver" && first != false {
				t.Fatal("deferred observation changed", first, err)
			}
			second, err := x.media(context.Background(), job, operation)
			if err != nil || starts != 2 || acknowledgements != 1 {
				t.Fatal("next observation reused a permanently deferred receipt", second, err, starts, acknowledgements)
			}
			if operation == "poll" && objectValue(second).Get("ok") != true || operation == "deliver" && second != true {
				t.Fatal("later completion was lost", second)
			}
			if retained == nil {
				t.Fatal("accepted completion was retired before canonical publication")
			}
		})
	}
}
