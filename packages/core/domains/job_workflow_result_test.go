package domains

import (
	"context"
	"errors"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRawWorkflowPublishesItsFinalContractBeforeRetiringCanonicalWork(t *testing.T) {
	for _, name := range []string{"consult_magi", "spawn_clara_agent", "foreach", "repeat"} {
		for _, ok := range []bool{true, false} {
			t.Run(name+map[bool]string{true: "/success", false: "/failure"}[ok], func(t *testing.T) {
				var retained *j.Object
				lost, retired := false, false
				h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
					q := objectValue(args)
					if action == "jobProvider" {
						return j.New("host", "workflow-result-test", "calls", []any{}), nil
					}
					if action != "domainObservations" {
						return nil, errors.New("result publication started another action")
					}
					if pending := objectValue(q.Get("pending")); pending != nil {
						if pending.Get("stage") == "workflow-result" && !lost {
							lost = true
							return nil, errors.New("publication temporarily unavailable")
						}
						retained = j.Clone(pending).(*j.Object)
					}
					if q.Get("settled") == "run:call" {
						retired, retained = true, nil
					}
					active := []any{}
					if retained != nil {
						active = append(active, retained)
					}
					return j.New("active", active), nil
				})
				t.Cleanup(h.Close)
				x, err := h.executionOwner(context.Background(), j.New("executionHost", "workflow-result-test"))
				if err != nil {
					t.Fatal(err)
				}
				profile, err := x.profile("user-1")
				if err != nil {
					t.Fatal(err)
				}
				request := j.New("name", name, "callId", "call", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "run", "workspace", h.root), "resources", []any{}, "dependencies", []any{})
				job, err := profile.Enqueue(request)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := x.jobCall("user-1", "claim", job.Get("id")); err != nil {
					t.Fatal(err)
				}
				retained = j.New("domain", "tool-invoke", "callId", "run:call", "user", "user-1", "toolInvocation", j.New("user", "user-1", "name", name), "publicationJobId", job.Get("id"), "completed", j.New("result", j.New("ok", true, "data", j.New("workflow_id", job.Get("id")))))
				ack := j.New("command", "ack-invoke", "input", request)
				if reply := x.directInvocation("user-1", ack); reply.Get("retryable") != true || retired {
					t.Fatal("workflow start acceptance was acknowledged as its final result", string(j.Encode(reply)))
				}
				result := j.New("ok", ok, "text", "Original α🐾", "data", j.New("partial", !ok), "attachments", []any{j.New("assetId", "original-asset")})
				if _, err := x.jobCall("user-1", "complete", job.Get("id"), result); err != nil {
					t.Fatal(err)
				}
				if err := x.effects().Acknowledge(context.Background(), job); err == nil || !lost || retired {
					t.Fatal("failed final publication was treated as settled", err, lost, retired)
				}
				if err := x.effects().Acknowledge(context.Background(), job); err != nil || retained.Get("stage") != "workflow-result" || retired {
					t.Fatal("final result was not retained for its caller", err, string(j.Encode(retained)))
				}
				x.host.StopAdmission()
				reply := x.directInvocation("user-1", j.New("command", "invoke", "input", request))
				if name == "consult_magi" || name == "spawn_clara_agent" {
					field := "result"
					if !ok {
						field = "error"
					}
					if reply.Get(field) != result.Get("text") {
						t.Fatal("raw agent contract changed", string(j.Encode(reply)))
					}
				} else if !j.DeepEqual(reply.Get("result"), result) {
					t.Fatal("raw loop lost structured or partial results", string(j.Encode(reply)))
				}
				if reply := x.directInvocation("user-1", ack); reply.Get("error") != nil || !retired {
					t.Fatal("canonical caller publication did not release its original receipt", string(j.Encode(reply)))
				}
			})
		}
	}
}
