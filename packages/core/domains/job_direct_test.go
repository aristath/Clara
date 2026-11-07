package domains

import (
	"context"
	"errors"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRawWorkflowAcknowledgementIsIdempotentAfterReceiptRetires(t *testing.T) {
	for _, name := range []string{"consult_magi", "spawn_clara_agent", "foreach", "repeat"} {
		t.Run(name, func(t *testing.T) {
			h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
				switch action {
				case "domainObservations":
					return j.New("active", []any{}), nil
				case "jobProvider":
					return j.New("host", "ack-test", "calls", []any{}, "status", "missing"), nil
				default:
					return nil, errors.New("repeated acknowledgement attempted an action")
				}
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "ack-test"))
			if err != nil {
				t.Fatal(err)
			}
			request := j.New("name", name, "callId", "call", "owner", j.New("userId", "user-1", "runId", "run"))
			for range 2 {
				reply := x.directInvocation("user-1", j.New("command", "ack-invoke", "input", request))
				if reply.Get("result") != true || reply.Get("error") != nil || reply.Get("retryable") != nil {
					t.Fatal("retired receipt prevented idempotent publication acknowledgement", string(j.Encode(reply)))
				}
			}
		})
	}
}

func TestRawAcknowledgementKeepsItsReceiptUntilCanonicalSettlement(t *testing.T) {
	for _, outcome := range []string{"pending", "succeeded", "retired"} {
		t.Run(outcome, func(t *testing.T) {
			var retained *j.Object
			retired := 0
			h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "domainObservations" {
					if q.Get("settled") == "run:call" {
						retained = nil
						retired++
					}
					active := []any{}
					if retained != nil {
						active = append(active, retained)
					}
					return j.New("active", active), nil
				}
				if action == "jobProvider" {
					return j.New("host", "ack-test", "calls", []any{}, "status", "missing"), nil
				}
				return nil, errors.New("acknowledgement started an action")
			})
			t.Cleanup(h.Close)
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "ack-test"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			request := j.New("name", "write_file", "callId", "call", "args", j.New("path", "accepted.txt", "content", "Accepted once"),
				"owner", j.New("userId", "user-1", "runId", "run", "workspace", h.root), "resources", []any{}, "dependencies", []any{})
			job, err := profile.Enqueue(request)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := x.jobCall("user-1", "claim", job.Get("id")); err != nil {
				t.Fatal(err)
			}
			retained = j.New("domain", "tool-invoke", "callId", "run:call", "user", "user-1", "toolInvocation", j.New("user", "user-1", "name", "write_file"),
				"publicationJobId", job.Get("id"), "completed", j.New("result", "Accepted once"))
			ack := j.New("command", "ack-invoke", "input", request)
			reply := x.directInvocation("user-1", ack)
			if reply.Get("retryable") != true || retained == nil || retired != 0 {
				t.Fatal("raw caller retired the only adoption receipt before job settlement", string(j.Encode(reply)), retired)
			}
			result := j.New("ok", true, "text", "Accepted once")
			if outcome == "pending" {
				if _, err := x.jobCall("user-1", "pending", job.Get("id"), []any{j.New("kind", "video", "id", "original-target")}, result); err != nil {
					t.Fatal(err)
				}
			} else {
				if _, err := x.jobCall("user-1", "complete", job.Get("id"), result); err != nil {
					t.Fatal(err)
				}
				if outcome == "retired" {
					if _, err := x.jobCall("user-1", "markDelivered", job.Get("id")); err != nil {
						t.Fatal(err)
					}
				}
			}
			reply = x.directInvocation("user-1", ack)
			if reply.Get("error") != nil || retained != nil || retired != 1 {
				t.Fatal("canonical settlement did not release its original raw receipt", string(j.Encode(reply)), retired)
			}
		})
	}
}
