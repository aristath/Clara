package domains

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestLiveCompletionPublishesDeferredSteersOnceAcrossLostRetentionReply(t *testing.T) {
	for _, drain := range []bool{false, true} {
		t.Run(map[bool]string{false: "deferred", true: "consumed"}[drain], func(t *testing.T) {
			var fail, failRetire atomic.Bool
			h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, _ string, _ string, args any) (any, error) {
				if state := objectValue(objectValue(args).Get("liveRun")); state != nil {
					if state.Get("status") == "done" && fail.CompareAndSwap(true, false) || state.Get("retired") == true && failRetire.CompareAndSwap(true, false) {
						return nil, errors.New("retained observation reply lost")
					}
				}
				return j.New(), nil
			})
			defer h.Close()
			call := func(command string, fields ...any) *j.Object {
				return h.liveRuns.Call(context.Background(), j.New("command", command, "userId", "user-1", "id", "run").Merge(j.New(fields...)))
			}
			for _, reply := range []*j.Object{call("create", "sessionId", ""), call("enqueue", "message", j.New("messageId", 1)), call("enqueue", "message", j.New("messageId", 2))} {
				if reply.Has("error") {
					t.Fatal(reply)
				}
			}
			if drain {
				if reply := call("drain"); len(values(reply.Get("value"))) != 2 {
					t.Fatal("steering was not consumed", reply)
				}
			}
			fail.Store(true)
			if reply := call("finish", "status", "done", "callId", "finish", "now", 1000); reply.Get("storage") != true {
				t.Fatal("retention failure was not exercised", reply)
			}
			if reply := call("finish", "status", "done", "callId", "finish", "now", 1000); reply.Has("error") {
				t.Fatal("finish did not recover", reply)
			}
			events := h.activity.recent("user-1", 0)
			if drain {
				if len(events) != 0 {
					t.Fatal("consumed steering was reported as deferred", events)
				}
			} else {
				if len(events) != 1 {
					t.Fatal("deferred activity was lost or duplicated", string(j.Encode(events)))
				}
				event := objectValue(objectValue(events[0]).Get("event")).Copy()
				event.Del("ts")
				if !j.DeepEqual(event, j.New("type", "chat.steer.deferred", "scope", "chat", "runId", "run", "userId", "user-1", "count", 2)) {
					t.Fatal("deferred activity changed", string(j.Encode(events)))
				}
			}
			if len(h.activity.recent("other", 0)) != 0 {
				t.Fatal("deferred steering activity crossed profile boundary")
			}
			failRetire.Store(true)
			if reply := call("cleanup", "now", 1000000); reply.Get("storage") != true {
				t.Fatal("retirement failure was not exercised", reply)
			}
			if reply := call("finish", "status", "done", "callId", "finish"); reply.Has("error") || len(h.activity.recent("user-1", 0)) != len(events) {
				t.Fatal("failed retirement repeated the deferred activity", reply)
			}
			if reply := call("cleanup", "now", 1000000); reply.Has("error") || len(h.activity.publications) != 0 {
				t.Fatal("retired run retained its publication receipt", reply)
			}
		})
	}
}

func TestLiveApplicationRestoresExactRunAndReceiptsThroughExistingObservationEndpoint(t *testing.T) {
	var mu sync.Mutex
	state := j.New("liveRuns", []any{})
	effect := func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("unexpected effect %s", action)
		}
		mu.Lock()
		defer mu.Unlock()
		if update := objectValue(args); update != nil {
			if run := objectValue(update.Get("liveRun")); run != nil {
				state.Set("liveRuns", []any{j.Clone(run)})
			}
			if checkpoint := update.Get("conversation"); checkpoint != nil {
				state.Set("conversation", j.Clone(checkpoint))
			}
		}
		return j.Clone(state), nil
	}
	root := t.TempDir()
	original := New(root, root, "user-1", effect)
	call := func(h *Handler, command, callID string, fields ...any) *j.Object {
		t.Helper()
		reply := h.privateCall(j.New("domain", "live-runs", "user", "user-1", "callId", callID,
			"request", j.New("command", command, "id", "run").Merge(j.New(fields...))))
		if reply.Has("error") {
			t.Fatalf("%s: %s", command, reply.Get("error"))
		}
		return reply
	}
	call(original, "create", "create", "sessionId", "")
	call(original, "text", "chunk", "text", "Accepted once")
	original.Close()
	replacement := New(root, root, "user-1", effect)
	defer replacement.Close()
	call(replacement, "text", "chunk", "text", "Accepted once")
	call(replacement, "finish", "finish", "status", "done")
	result := call(replacement, "get", "get")
	run := objectValue(result.Get("result"))
	if run.Get("assistantContent") != "Accepted once" || run.Get("status") != "done" {
		t.Fatal("owner replacement repeated or lost accepted output", string(j.Encode(result)))
	}
	other := replacement.privateCall(j.New("domain", "live-runs", "user", "other", "request", j.New("command", "get", "id", "run", "userId", "user-1")))
	if other.Get("result") != nil {
		t.Fatal("request payload overrode the original profile identity")
	}
}

func TestLiveApplicationActivityUsesNativeSequenceAndProfileVisibility(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	for _, user := range []string{"user-1", "other"} {
		reply := h.privateCall(j.New("domain", "activity", "user", user, "request", j.New("command", "emit", "event", j.New("type", "fixture", "userId", user))))
		if objectValue(reply.Get("result")).Get("type") != "fixture" {
			t.Fatal("native envelope was not returned", string(j.Encode(reply)))
		}
	}
	reply := h.privateCall(j.New("domain", "activity", "user", "user-1", "request", j.New("command", "recent", "since", "0")))
	rows := values(reply.Get("result"))
	if len(rows) != 1 || objectValue(objectValue(rows[0]).Get("event")).Get("userId") != "user-1" {
		t.Fatal("native activity exposed another profile", string(j.Encode(reply)))
	}
}

func TestLiveApplicationReopensAdmissionForANewVerifiedTransportHost(t *testing.T) {
	var current atomic.Value
	current.Store("original")
	h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action == "jobProvider" {
			return j.New("host", current.Load(), "calls", []any{}), nil
		}
		return j.New(), nil
	})
	defer h.Close()
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{}, nil })
	call := func(host, command, id string, fields ...any) *j.Object {
		return h.privateCall(j.New("domain", "live-runs", "user", "user-1", "executionHost", host,
			"request", j.New("command", command, "id", id).Merge(j.New(fields...))))
	}
	if result := call("original", "create", "run", "sessionId", ""); result.Has("error") {
		t.Fatal(result)
	}
	if result := call("original", "text", "run", "text", "Accepted answer"); result.Has("error") {
		t.Fatal(result)
	}
	if result := call("original", "shutdown", ""); result.Has("error") {
		t.Fatal(result)
	}
	// This fixture drives live state manually. Complete the cancellation that
	// the actual native invocation performs before transport shutdown returns.
	if result := call("original", "finish", "run", "status", "cancelled"); result.Has("error") {
		t.Fatal(result)
	}
	if result := call("original", "create", "too-early", "sessionId", ""); !result.Has("error") {
		t.Fatal("same transport reopened admission during shutdown", result)
	}
	current.Store("replacement")
	started := h.executionCall(context.Background(), j.New("command", "start", "user", "user-1", "executionHost", "replacement"))
	if started.Has("error") {
		t.Fatal("new verified host could not start", started)
	}
	state, err := h.liveRuns.Snapshot("user-1", "run")
	if err != nil || state.Get("status") != "cancelled" || state.Get("assistantContent") != "Accepted answer" {
		t.Fatal("transport replacement lost the settled native outcome", state, err)
	}
	if result := call("replacement", "create", "next", "sessionId", ""); result.Has("error") {
		t.Fatal("shutdown admission was not reopened for the new lifetime", result)
	}
	if stale := call("original", "text", "next", "text", "Stale callback"); !stale.Has("error") || stale.Has("next") {
		t.Fatal("stale host was accepted or retried indefinitely", stale)
	}
}

func TestAsyncLiveReadWaitsForAcceptedRegistrationPublication(t *testing.T) {
	publishing, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	h := New(t.TempDir(), t.TempDir(), "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" && objectValue(objectValue(args).Get("liveRun")).Get("id") == "pending" {
			once.Do(func() { close(publishing) })
			select {
			case <-release:
			case <-ctx.Done():
				return nil, context.Cause(ctx)
			}
		}
		return j.New(), nil
	})
	defer h.Close()
	created := make(chan *j.Object, 1)
	go func() {
		created <- h.liveRuns.Call(context.Background(), j.New("command", "create", "userId", "user-1", "id", "pending", "sessionId", ""))
	}()
	<-publishing
	request := j.New("domain", "live-runs", "user", "user-1", "waitForObservation", true, "observations", j.New(), "request", j.New("command", "lookup", "id", "pending"))
	waiting := h.liveRunCall(context.Background(), request)
	close(release)
	if reply := <-created; reply.Has("error") {
		t.Fatal(reply)
	}
	if waiting.Get("storage") != true || !j.DeepEqual(waiting.Get("next"), request) || contextNumber(waiting.Get("delay")) != 250 {
		t.Fatal("accepted registration read did not retain its asynchronous retry", string(j.Encode(waiting)))
	}
	ready := h.liveRunCall(context.Background(), objectValue(waiting.Get("next")))
	if ready.Has("error") || objectValue(ready.Get("result")).Get("id") != "pending" {
		t.Fatal("registration observation did not become readable", string(j.Encode(ready)))
	}
}
