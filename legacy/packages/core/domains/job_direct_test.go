package domains

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Preserve the TS direct-caller contracts for an uninterruptible provider which
// returns successful raw bytes after user cancellation. Real OS process tests
// separately verify cancelled processes; they must not fake this late outcome.
func TestRawInvocationKeepsLateAcceptedShellResultAfterCancelAndCoreReplacement(t *testing.T) {
	for _, replace := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel", true: "cancel-then-replace"}[replace], func(t *testing.T) {
			h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
			if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1"), 0700); err != nil {
				t.Fatal(err)
			}
			h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
			x, err := h.chatExecutionOwner(t.Context(), "user-1", j.New("executionHost", provider.id))
			if err != nil {
				t.Fatal(err)
			}
			accepted, release := make(chan context.Context, 1), make(chan struct{})
			var starts atomic.Int32
			stdout := map[bool]string{false: "Accepted once", true: "Accepted despite cancellation"}[replace]
			raw := j.New("stdout", stdout, "stderr", "", "exitCode", 0)
			original := provider.calls.execute
			provider.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
				if objectValue(input.Get("effect")).Get("kind") != "shell" {
					return original(ctx, input, call)
				}
				starts.Add(1)
				accepted <- ctx
				<-release
				return j.New("value", raw)
			}
			released := false
			t.Cleanup(func() {
				if !released {
					close(release)
				}
			})
			request := j.New("name", "run_shell", "callId", "original", "args", j.New("command", "controlled"), "owner", j.New("userId", "user-1", "runId", "original-run", "profile", "playbooks", "workspace", h.root), "resources", []any{}, "dependencies", []any{})
			input := j.New("command", "invoke", "input", request, "toolContext", j.New("profile", "playbooks"))
			finished := make(chan *j.Object, 1)
			go func() { finished <- x.directInvocation("user-1", input) }()
			var physical context.Context
			select {
			case physical = <-accepted:
			case <-time.After(3 * time.Second):
				t.Fatal("original physical call was not accepted")
			}
			if reply := x.directInvocation("user-1", input.Copy().Merge(j.New("command", "cancel-invoke"))); reply.Get("result") != true || reply.Has("error") {
				t.Fatal("explicit cancellation was not accepted by its original owner", string(j.Encode(reply)))
			}
			select {
			case <-physical.Done():
			case <-time.After(3 * time.Second):
				t.Fatal("cancellation did not reach the original physical context")
			}
			if replace {
				h.Close()
				<-finished
				h = New(h.root, h.appRoot, "user-1", provider.Call)
				t.Cleanup(h.Close)
				h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
				x, err = h.chatExecutionOwner(t.Context(), "user-1", j.New("executionHost", provider.id))
				if err != nil {
					t.Fatal(err)
				}
			}
			close(release)
			released = true
			if !replace {
				if reply := <-finished; reply.Get("error") != "context canceled" {
					t.Fatal("cancelled caller did not leave its original observation", string(j.Encode(reply)))
				}
			}
			replay := x.directInvocation("user-1", input)
			if result := objectValue(replay.Get("result")); result.Get("ok") != true || result.Get("text") != stdout || !j.DeepEqual(result.Get("data"), raw) || starts.Load() != 1 {
				t.Fatal("replacement changed accepted bytes or repeated the original callback", starts.Load(), string(j.Encode(replay)))
			}
			ack := x.directInvocation("user-1", input.Copy().Merge(j.New("command", "ack-invoke")))
			if ack.Has("error") || ack.Get("result") != true {
				t.Fatal("late accepted result could not be acknowledged", string(j.Encode(ack)))
			}
		})
	}
}

func TestRawInvocationRetainsNonfiniteArgumentsThroughFailureAndReplay(t *testing.T) {
	for _, offset := range []float64{math.Inf(1), math.Inf(-1), math.NaN()} {
		t.Run(j.String(offset), func(t *testing.T) {
			h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
			x, err := h.executionOwner(t.Context(), j.New("executionHost", provider.id))
			if err != nil {
				t.Fatal(err)
			}
			request := j.New("name", "media_list", "callId", "original", "args", j.New("offset", offset),
				"owner", j.New("userId", "user-1", "runId", "original-run", "profile", "playbooks", "workspace", h.root), "dependencies", []any{})
			input := j.New("command", "invoke", "input", request, "toolContext", j.New("profile", "playbooks"))
			first := x.directInvocation("user-1", input)
			if !strings.Contains(stringValue(first.Get("error")), "offset") {
				t.Fatal("nonfinite offset became an omitted argument", string(j.Encode(first)))
			}
			request.Set("args", j.New("offset", 0))
			if replay := x.directInvocation("user-1", input); !j.DeepEqual(replay, first) {
				t.Fatal("replay changed the accepted failure", string(j.Encode(replay)))
			}
			if reply := x.directInvocation("user-1", input.Copy().Merge(j.New("command", "ack-invoke"))); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
		})
	}
}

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
