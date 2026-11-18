package domains

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Ported from the pinned TS JobProviderCalls assertions. Effects are held below
// orchestration so lost replies and cancellation cannot accidentally re-execute.
func physicalTestInput(kind string) *j.Object {
	return j.New("operation", "tool-effect", "effect", j.New("kind", kind),
		"job", j.New("id", "job", "args", j.New("prompt", "test image"), "owner", j.New("userId", "user-1")))
}

func physicalTestRequest(t *testing.T, calls *physicalCalls, user string, args *j.Object) *j.Object {
	t.Helper()
	reply, err := calls.request(user, args)
	if err != nil {
		t.Fatal(err)
	}
	return reply
}

// The predecessor's completion adapter could return late after cancellation,
// including non-HTTP-shaped errors supplied by a provider. Registry settlement
// keeps those opaque fields rather than coercing status or inventing a body.
func TestPhysicalCallsRetainLateCompletionFailuresWithoutCoercingMetadata(t *testing.T) {
	for _, failure := range []*j.Object{
		j.New("message", "Original model transport failure", "storage", false, "outcomeUnknown", false),
		j.New("message", "Original model transport failure", "storage", false, "outcomeUnknown", false, "status", 503, "body", strings.Repeat("🐾", 300)),
		j.New("message", "Original model transport failure", "storage", false, "outcomeUnknown", false, "status", "504"),
	} {
		t.Run(j.String(failure.Get("status")), func(t *testing.T) {
			accepted, release := make(chan struct{}), make(chan struct{})
			var physical context.Context
			calls := newPhysicalCalls(t.Context(), func(ctx context.Context, _ *j.Object, _ *physicalCall) *j.Object {
				physical = ctx
				close(accepted)
				<-release
				return j.New("failure", failure)
			})
			start := j.New("command", "start", "id", "original-completion", "input", physicalTestInput("subconscious-completion"))
			physicalTestRequest(t, calls, "user-1", start)
			<-accepted
			physicalTestRequest(t, calls, "user-1", j.New("command", "cancel", "id", "original-completion"))
			if physical.Err() == nil {
				t.Fatal("original completion did not receive cancellation")
			}
			close(release)
			calls.running.Wait()
			reply := physicalTestRequest(t, calls, "user-1", start)
			if reply.Get("status") != "done" || !j.DeepEqual(reply.Get("failure"), failure) || !j.DeepEqual(physicalTestRequest(t, calls, "user-1", start), reply) {
				t.Fatal("late original failure changed", string(j.Encode(reply)))
			}
			physicalTestRequest(t, calls, "user-1", j.New("command", "ack", "id", "original-completion", "receipt", reply.Get("receipt")))
		})
	}
}

func TestPhysicalCallsRetainAcceptedIdentityAndIsolateInputsAndProfiles(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		finish := make(chan struct{})
		dispatched := 0
		calls := newPhysicalCalls(t.Context(), func(_ context.Context, input *j.Object, _ *physicalCall) *j.Object {
			dispatched++
			objectValue(objectValue(input.Get("job")).Get("args")).Set("prompt", "provider-local mutation")
			<-finish
			return j.New("value", j.New("text", "Already rendered", "number", math.Copysign(0, -1), "infinity", math.Inf(1)))
		})
		input := physicalTestInput("playbook-process")
		start := j.New("command", "start", "id", "stable", "input", input)
		if physicalTestRequest(t, calls, "user-1", start).Get("status") != "running" {
			t.Fatal("first admission must register before dispatch")
		}
		physicalTestRequest(t, calls, "user-1", start)
		synctest.Wait()
		if dispatched != 1 {
			t.Fatal("reattachment dispatched another effect")
		}
		for _, command := range []string{"status", "cancel", "control", "ack"} {
			if physicalTestRequest(t, calls, "clara", j.New("command", command, "id", "stable")).Get("status") != "missing" {
				t.Fatal("foreign profile observed or controlled an invocation")
			}
		}
		if _, err := calls.request("clara", start); err == nil || err.Error() != "Provider invocation owner does not match" {
			t.Fatalf("foreign admission: %v", err)
		}
		different := objectValue(j.Clone(start))
		objectValue(objectValue(objectValue(different.Get("input")).Get("job")).Get("args")).Set("prompt", "another action")
		if _, err := calls.request("user-1", different); err == nil || err.Error() != "Provider invocation identity already belongs to another action" {
			t.Fatalf("conflicting admission: %v", err)
		}
		objectValue(objectValue(input.Get("job")).Get("args")).Set("prompt", "caller mutation")
		inventory := objectValue(calls.inventory("user-1")[0])
		if objectValue(objectValue(objectValue(inventory.Get("input")).Get("job")).Get("args")).Get("prompt") != "test image" {
			t.Fatal("original adoption input was mutated")
		}
		inventory.Set("input", nil)
		if objectValue(calls.inventory("user-1")[0]).Get("input") == nil || len(calls.inventory("clara")) != 0 {
			t.Fatal("inventory leaked its storage or another profile")
		}
		close(finish)
		synctest.Wait()
		accepted := physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "stable"))
		value := objectValue(accepted.Get("value"))
		if accepted.Get("status") != "done" || value.Get("text") != "Already rendered" || !math.Signbit(value.Get("number").(float64)) || !math.IsInf(value.Get("infinity").(float64), 1) {
			t.Fatalf("raw accepted result changed: %s", j.Encode(accepted))
		}
		value.Set("text", "observer mutation")
		if objectValue(physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "stable")).Get("value")).Get("text") != "Already rendered" {
			t.Fatal("observer changed retained output")
		}
		wrong := physicalTestRequest(t, calls, "user-1", j.New("command", "ack", "id", "stable", "receipt", "other"))
		if wrong.Get("receipt") != accepted.Get("receipt") {
			t.Fatal("wrong acknowledgement forgot the result")
		}
		for range 2 {
			if physicalTestRequest(t, calls, "user-1", j.New("command", "ack", "id", "stable", "receipt", accepted.Get("receipt"))).Get("status") != "missing" {
				t.Fatal("matching acknowledgement did not settle")
			}
		}
	})
}

func TestPhysicalCallsPreservePagesCallbacksAndConsumedBackpressure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		published := 0
		raw := `{"id":"call:0","arguments":{"value":"\ud800"}}`
		var callbackMu sync.Mutex
		callbacks := []any{`{"id":"call:0","method":"finish","recoverable":false}`}
		calls := newPhysicalCalls(t.Context(), func(_ context.Context, _ *j.Object, call *physicalCall) *j.Object {
			call.setControl(func(command *j.Object) (any, error) {
				callbackMu.Lock()
				defer callbackMu.Unlock()
				switch command.Get("type") {
				case "observe":
					return j.Clone(callbacks), nil
				case "prepare":
					return raw, nil
				case "return":
					callbacks = []any{}
				}
				return nil, nil
			})
			for index := range 260 {
				call.publish(j.New("type", "output", "data", fmt.Sprintf("line %d α🐾", index)))
				published++
			}
			return j.New("value", "original VM result")
		})
		physicalTestRequest(t, calls, "user-1", j.New("command", "start", "id", "vm", "input", physicalTestInput("playbook-javascript")))
		synctest.Wait()
		if published != 128 {
			t.Fatalf("unconsumed console must backpressure at 128: %d", published)
		}
		page := func(after float64, consumed bool) *j.Object {
			args := j.New("command", "status", "id", "vm", "after", after)
			if consumed {
				args.Set("consumed", after)
			}
			return physicalTestRequest(t, calls, "user-1", args)
		}
		first := page(0, false)
		if !j.DeepEqual(first, page(0, false)) || len(values(objectValue(first.Get("progress")).Get("events"))) != 128 {
			t.Fatal("observation consumed or changed the original page")
		}
		if physicalTestRequest(t, calls, "user-1", j.New("command", "control", "id", "vm", "control", j.New("type", "prepare", "id", "call:0"))).Get("controlValue") != raw {
			t.Fatal("callback arguments lost their exact wire value")
		}
		page(128, true)
		synctest.Wait()
		if published != 256 {
			t.Fatal("retained consumed offset did not release backpressure")
		}
		second := objectValue(page(128, false).Get("progress"))
		if objectValue(values(second.Get("events"))[0]).Get("data") != "line 128 α🐾" {
			t.Fatal("second page was not the original continuation")
		}
		physicalTestRequest(t, calls, "user-1", j.New("command", "control", "id", "vm", "control", j.New("type", "return", "id", "call:0")))
		page(256, true)
		synctest.Wait()
		last := page(256, false)
		if published != 260 || last.Get("status") != "done" || last.Get("value") != "original VM result" || len(values(last.Get("pending"))) != 0 || len(values(objectValue(last.Get("progress")).Get("events"))) != 4 {
			t.Fatalf("terminal console/result/callback state changed: %s", j.Encode(last))
		}
	})
}

func TestPhysicalCallsCancellationKeepsActualOutcomeAndShutdownCause(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(fmt.Sprint(shutdown), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				finish := make(chan struct{})
				var physical context.Context
				calls := newPhysicalCalls(t.Context(), func(ctx context.Context, _ *j.Object, _ *physicalCall) *j.Object {
					physical = ctx
					<-finish // A real effect may finish despite a cancellation request.
					return j.New("value", "Saved before shutdown")
				})
				physicalTestRequest(t, calls, "user-1", j.New("command", "start", "id", "cancel", "input", physicalTestInput("shell")))
				synctest.Wait()
				reply := physicalTestRequest(t, calls, "user-1", j.New("command", "cancel", "id", "cancel", "shutdown", shutdown))
				if reply.Get("status") != "running" || physical.Err() == nil || errors.Is(context.Cause(physical), conversations.ErrJobShutdown) != shutdown {
					t.Fatal("cancellation discarded the physical lifetime or its shutdown cause")
				}
				close(finish)
				synctest.Wait()
				if physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "cancel")).Get("value") != "Saved before shutdown" {
					t.Fatal("cancelled observer hid a completed effect")
				}
			})
		})
	}
	synctest.Test(t, func(t *testing.T) {
		calls := newPhysicalCalls(t.Context(), func(context.Context, *j.Object, *physicalCall) *j.Object {
			t.Error("cancelled admission dispatched an effect")
			return j.New()
		})
		physicalTestRequest(t, calls, "user-1", j.New("command", "start", "id", "pre-cancelled", "input", physicalTestInput("shell"), "cancelled", true, "shutdown", true))
		synctest.Wait()
		reply := physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "pre-cancelled"))
		if objectValue(reply.Get("failure")).Get("message") != conversations.ErrJobShutdown.Error() {
			t.Fatal("pre-cancelled admission lost its original shutdown classification")
		}
	})
}

// Original job-request-effects.ts expectations: a provider may finish with its
// own complete result after abort. This is independent of the OS process
// runner's separate contract (a cancelled command has a null exit code).
func TestPhysicalShellReceiptKeepsPreparedRequestAndLateRawResult(t *testing.T) {
	for _, timeout := range []any{nil, float64(0), float64(123456)} {
		t.Run(j.String(timeout), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				finish := make(chan struct{})
				defer close(finish)
				effect := j.New("kind", "shell", "command", "literal command", "cwd", "/configured/workspace",
					"env", j.New("CLARA_USER_ID", "user-1", "CLARA_DATA_DIR", "/configured/data", "CLARA_APP_ROOT", "/configured/app"))
				if timeout != nil {
					effect.Set("timeoutMs", timeout)
				}
				raw := j.New("stdout", "  raw stdout\n", "stderr", "raw stderr\n", "exitCode", float64(42), "timedOut", false, "signal", nil, "cancelled", true)
				var physical context.Context
				dispatched := 0
				calls := newPhysicalCalls(t.Context(), func(ctx context.Context, input *j.Object, _ *physicalCall) *j.Object {
					dispatched++
					physical = ctx
					if !j.DeepEqual(input.Get("effect"), effect) {
						t.Error("prepared request changed", string(j.Encode(input)))
					}
					<-finish
					return j.New("value", raw)
				})
				input := physicalTestInput("shell").Merge(j.New("effect", effect))
				start := j.New("command", "start", "id", "original-shell", "input", input)
				physicalTestRequest(t, calls, "user-1", start)
				synctest.Wait()
				physicalTestRequest(t, calls, "user-1", j.New("command", "cancel", "id", "original-shell"))
				if physical == nil || physical.Err() == nil {
					t.Fatal("cancellation did not reach the accepted provider")
				}
				finish <- struct{}{}
				synctest.Wait()
				first := physicalTestRequest(t, calls, "user-1", start)
				if first.Get("status") != "done" || !j.DeepEqual(first.Get("value"), raw) || dispatched != 1 || !j.DeepEqual(first, physicalTestRequest(t, calls, "user-1", start)) {
					t.Fatal("cancellation or replay replaced the original raw outcome", string(j.Encode(first)))
				}
				physicalTestRequest(t, calls, "user-1", j.New("command", "ack", "id", "original-shell", "receipt", first.Get("receipt")))
			})
		})
	}
}

func TestPhysicalCallsRetryCleanupOnceWithoutRepeatingAcceptedEffect(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var released atomic.Int32
		dispatched := 0
		calls := newPhysicalCalls(t.Context(), func(_ context.Context, _ *j.Object, call *physicalCall) *j.Object {
			dispatched++
			call.retain(func() error {
				if released.Add(1) == 1 {
					return errors.New("Lease release reply lost")
				}
				return nil
			})
			return j.New("value", "Accepted output")
		})
		physicalTestRequest(t, calls, "user-1", j.New("command", "start", "id", "lease", "input", physicalTestInput("playbook-guard")))
		synctest.Wait()
		accepted := physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "lease"))
		ack := j.New("command", "ack", "id", "lease", "receipt", accepted.Get("receipt"))
		if _, err := calls.request("user-1", ack); err == nil || err.Error() != "Lease release reply lost" {
			t.Fatalf("cleanup failure: %v", err)
		}
		if !j.DeepEqual(accepted, physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "lease"))) {
			t.Fatal("failed cleanup discarded or rewrote the accepted outcome")
		}
		var group sync.WaitGroup
		for range 2 {
			group.Go(func() {
				reply, err := calls.request("user-1", ack)
				if err != nil || reply.Get("status") != "missing" {
					t.Errorf("concurrent cleanup: %v %s", err, j.Encode(reply))
				}
			})
		}
		group.Wait()
		if released.Load() != 2 || dispatched != 1 || len(calls.inventory("user-1")) != 0 {
			t.Fatal("cleanup repeated a handle release or an accepted effect")
		}
	})
}

func TestPhysicalCallsKeepOriginalFailureClassificationWithoutRedispatch(t *testing.T) {
	for _, row := range []struct {
		failure          error
		storage, unknown bool
	}{
		{conversations.JobStorageUnavailable("Repair original storage"), true, false},
		{&conversations.JobOutcomeUnknown{Err: errors.New("Accepted but reply lost")}, false, true},
		{errors.New("Provider rejected request"), false, false},
	} {
		t.Run(row.failure.Error(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				dispatched := 0
				calls := newPhysicalCalls(t.Context(), func(context.Context, *j.Object, *physicalCall) *j.Object {
					dispatched++
					return physicalFailure(row.failure)
				})
				request := j.New("command", "start", "id", "original-failure", "input", physicalTestInput("shell"))
				physicalTestRequest(t, calls, "user-1", request)
				synctest.Wait()
				expected := j.New("message", row.failure.Error(), "storage", row.storage, "outcomeUnknown", row.unknown)
				for range 2 {
					result := physicalTestRequest(t, calls, "user-1", request)
					if result.Get("status") != "done" || !j.DeepEqual(result.Get("failure"), expected) || dispatched != 1 {
						t.Fatal("retained failure changed or redispatched its action", dispatched, string(j.Encode(result)))
					}
				}
			})
		})
	}
}
