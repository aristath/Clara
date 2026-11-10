package domains

import (
	"context"
	"errors"
	"math"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookWaitHasNoFiveMinuteDeadline(t *testing.T) {
	provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), nil)
	t.Cleanup(func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	canonicalPhysicalRun(t, provider, "running")
	synctest.Test(t, func(t *testing.T) {
		finished := make(chan *j.Object, 1)
		go func() {
			value, err := provider.readRun(t.Context(), "accepted-tool-job", math.Inf(1))
			if err != nil {
				t.Error(err)
			}
			finished <- value
		}()
		synctest.Wait()
		time.Sleep(301 * time.Second)
		select {
		case value := <-finished:
			t.Fatal("accepted manual wait expired before completion", string(j.Encode(value)))
		default:
		}
		if reply := provider.records([]any{playbookRecord("updatePlaybookRun", "accepted-tool-job", j.New("status", "succeeded"), float64(4))}); reply.Has("failure") {
			t.Fatal(string(j.Encode(reply)))
		}
		time.Sleep(time.Second)
		if value := <-finished; objectValue(value.Get("run")).Get("status") != "succeeded" || contextNumber(value.Get("waitedMs")) < 301000 {
			t.Fatal("the original wait lost its saved outcome", string(j.Encode(value)))
		}
	})
}

func canonicalPhysicalRun(t *testing.T, p *ExecutionProvider, status string) {
	t.Helper()
	reply := p.records([]any{
		playbookRecord("createPlaybookRun", j.New("id", "accepted-tool-job", "playbookId", "original", "title", "Original title", "mode", "manual", "runAsUserId", "user-1"), float64(1)),
		playbookRecord("recordExecutionEvent", "accepted-tool-job", j.New("type", "node:complete", "id", "render", "label", "Saved image", "output", "uninterpreted raw output α🐾"), j.New(), nil, false, float64(2)),
		playbookRecord("updatePlaybookRun", "accepted-tool-job", j.New("status", status, "error", "raw error"), float64(3)),
	})
	if reply.Has("failure") {
		t.Fatal(string(j.Encode(reply)))
	}
}

// These are the original job-playbook-effects terminal-result assertions,
// exercised through the retained native owner and its actual canonical store.
func TestNativePhysicalPlaybookRetainsEveryPredecessorTerminalOutcome(t *testing.T) {
	for _, status := range []string{"succeeded", "failed", "cancelled", "interrupted"} {
		t.Run(status, func(t *testing.T) {
			var admissions atomic.Int32
			var provider *ExecutionProvider
			provider = NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), func(_ context.Context, action, user string, value any) (any, error) {
				admissions.Add(1)
				q := objectValue(value)
				want := j.New("playbookId", "original", "runId", "accepted-tool-job", "triggeringUserId", "user-1", "body",
					j.New("inputs", j.New("literal", []any{true, nil, "α🐾"}), "reasoning_effort", "medium"), "queue", true)
				if action != "executionPlaybook" || user != "user-1" || q.Get("command") != "start" || !j.DeepEqual(q.Get("request"), want) {
					return j.New("error", "predecessor admission arguments changed"), nil
				}
				return j.New("result", j.New("playbookRunId", "accepted-tool-job")), nil
			})
			t.Cleanup(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				if err := provider.Close(ctx); err != nil {
					t.Error(err)
				}
			})
			canonicalPhysicalRun(t, provider, status)
			input := nativePhysicalPlaybookInput()
			objectValue(input.Get("effect")).Set("playbookId", "original")
			start := j.New("command", "start", "id", "original-physical", "input", input)
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
				t.Fatal(err)
			}
			reply := waitNativePhysicalReceipt(t, provider, "original-physical")
			value := objectValue(reply.Get("value"))
			run, err := provider.runtime.Read("getPlaybookRun", "accepted-tool-job")
			output := j.New("stepId", "render", "label", "Saved image", "output", "uninterpreted raw output α🐾")
			if err != nil || reply.Has("failure") || !j.DeepEqual(value.Get("run"), run) || !j.DeepEqual(value.Get("output"), output) || contextNumber(value.Get("waitedMs")) < 0 || admissions.Load() != 1 {
				t.Fatal("raw terminal result or original admission changed", err, string(j.Encode(reply)), admissions.Load())
			}
			// Once accepted, observation must not reread a changed canonical source.
			if result := provider.records([]any{playbookRecord("updatePlaybookRun", "accepted-tool-job", j.New("error", "changed after acceptance"), float64(4))}); result.Has("failure") {
				t.Fatal(string(j.Encode(result)))
			}
			again, err := provider.Call(t.Context(), "jobProvider", "user-1", start)
			if err != nil || !j.DeepEqual(again, reply) || admissions.Load() != 1 {
				t.Fatal("terminal observation replayed admission or replaced its output", err)
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original-physical", "receipt", reply.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
		})
	}
}

type waitingPlaybookContext struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (c *waitingPlaybookContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

func TestNativePlaybookReadPrefersSavedTerminalOutputWhenCancellationRaces(t *testing.T) {
	provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), nil)
	t.Cleanup(func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	canonicalPhysicalRun(t, provider, "running")
	parent, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	ctx := &waitingPlaybookContext{Context: parent, waiting: make(chan struct{})}
	type result struct {
		value *j.Object
		err   error
	}
	completed := make(chan result, 1)
	go func() {
		value, err := provider.readRun(ctx, "accepted-tool-job", math.Inf(1))
		completed <- result{value, err}
	}()
	select {
	case <-ctx.waiting:
	case <-time.After(5 * time.Second):
		t.Fatal("read did not reach its cancellable wait")
	}
	if reply := provider.records([]any{playbookRecord("updatePlaybookRun", "accepted-tool-job", j.New("status", "succeeded"), float64(4))}); reply.Has("failure") {
		t.Fatal(string(j.Encode(reply)))
	}
	cancel(errors.New("User cancelled"))
	select {
	case got := <-completed:
		if got.err != nil || objectValue(got.value.Get("run")).Get("status") != "succeeded" || objectValue(got.value.Get("output")).Get("output") != "uninterpreted raw output α🐾" {
			t.Fatal("cancellation discarded a proven terminal save", got.err, string(j.Encode(got.value)))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("read did not settle after cancellation")
	}
}

func TestNativePhysicalPlaybookDoesNotAdmitAnAlreadyCancelledInvocation(t *testing.T) {
	var admissions atomic.Int32
	provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), func(context.Context, string, string, any) (any, error) { admissions.Add(1); return nil, nil })
	t.Cleanup(func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	ctx, cancel := context.WithCancelCause(t.Context())
	cancel(errors.New("Already cancelled"))
	reply := provider.runPlaybook(ctx, "user-1", nativePhysicalPlaybookInput(), &physicalCall{id: "unused"})
	if objectValue(reply.Get("failure")).Get("message") != "Already cancelled" || admissions.Load() != 0 {
		t.Fatal("cancelled invocation admitted work", string(j.Encode(reply)))
	}
}

func TestNativePhysicalPlaybookCompletionWaitsForItsOwnAdmissionRelease(t *testing.T) {
	provider := NewExecutionProvider(filepath.Join(t.TempDir(), ".clara"), func(context.Context, string, string, any) (any, error) {
		return j.New("result", j.New("playbookRunId", "accepted-tool-job")), nil
	})
	t.Cleanup(func() {
		if err := provider.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	canonicalPhysicalRun(t, provider, "succeeded")
	guard, err := provider.Call(t.Context(), "playbookGuard", "user-1", j.New("op", "acquire", "playbookId", "native-queue", "run", j.New("source", "manual", "runId", "accepted-tool-job")))
	if err != nil {
		t.Fatal(err)
	}
	input := nativePhysicalPlaybookInput()
	started := make(chan struct{})
	provider.effect = func(context.Context, string, string, any) (any, error) {
		close(started)
		return j.New("result", j.New("playbookRunId", "accepted-tool-job")), nil
	}
	finished := make(chan *j.Object, 1)
	go func() {
		finished <- provider.runPlaybook(t.Context(), "user-1", input, &physicalCall{id: "original-waiter"})
	}()
	<-started
	select {
	case <-finished:
		t.Fatal("caller received completion while its original admission was still held")
	case <-time.After(20 * time.Millisecond):
	}
	if _, err := provider.Call(t.Context(), "playbookGuard", "user-1", j.New("op", "release", "token", objectValue(guard).Get("token"))); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-finished:
		if reply.Has("failure") || objectValue(objectValue(reply.Get("value")).Get("run")).Get("status") != "succeeded" {
			t.Fatal("admission release lost the original terminal result", string(j.Encode(reply)))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("caller did not receive completion after its admission released")
	}
}
