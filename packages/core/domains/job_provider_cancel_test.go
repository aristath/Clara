package domains

import (
	"context"
	"errors"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobProviderRetiresRejectedStopsButKeepsConfirmedOrUncertainOnes(t *testing.T) {
	for _, uncertain := range []bool{false, true} {
		t.Run(map[bool]string{false: "rejected", true: "uncertain"}[uncertain], func(t *testing.T) {
			var retained *j.Object
			starts, acknowledgements := 0, 0
			h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "domainObservations" {
					return j.New("active", []any{}), nil
				}
				if action != "jobProvider" {
					return nil, errors.New("unexpected callback")
				}
				q := objectValue(args)
				switch q.Get("command") {
				case "start":
					if retained == nil {
						starts++
						retained = j.New("id", q.Get("id"), "input", q.Get("input"), "host", "test-provider", "status", "done", "receipt", starts)
						if starts == 1 {
							retained.Set("failure", j.New("message", "Provider unavailable", "storage", false, "outcomeUnknown", uncertain))
						}
					}
				case "list":
					rows := []any{}
					if retained != nil {
						rows = append(rows, retained)
					}
					return j.New("host", "test-provider", "calls", rows), nil
				case "ack":
					if retained != nil && q.Get("receipt") == retained.Get("receipt") {
						acknowledgements++
						retained = nil
					}
				case "status":
				default:
					return nil, errors.New("unexpected provider operation")
				}
				if retained == nil {
					return j.New("host", "test-provider", "status", "missing"), nil
				}
				return retained.Copy(), nil
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "test-provider"))
			if err != nil {
				t.Fatal(err)
			}
			job := j.New("id", "original", "name", "video_render", "status", "pending", "owner", j.New("userId", "user-1"), "external", []any{j.New("kind", "video", "id", "accepted-video")})
			ctx := context.Background()
			if err := x.effects().Cancel(ctx, job); err == nil {
				t.Fatal("provider failure was hidden")
			}
			if err := x.acknowledgeProviders(ctx, job, false); err != nil {
				t.Fatal(err)
			}
			if uncertain {
				if err := x.effects().Cancel(ctx, job); err == nil || starts != 1 || acknowledgements != 0 {
					t.Fatal("uncertain stop was repeated", err, starts, acknowledgements)
				}
				return
			}
			for range 2 {
				if err := x.effects().Cancel(ctx, job); err != nil {
					t.Fatal("rejected stop could not recover", err)
				}
				if err := x.acknowledgeProviders(ctx, job, false); err != nil {
					t.Fatal(err)
				}
			}
			if starts != 2 || acknowledgements != 1 {
				t.Fatal("confirmed stop repeated or rejection froze", starts, acknowledgements)
			}
			job.Set("status", "cancelled")
			if err := x.acknowledgeProviders(ctx, job, false); err != nil || retained != nil || acknowledgements != 2 {
				t.Fatal("terminal stop receipt did not settle", err, acknowledgements)
			}
		})
	}
}
