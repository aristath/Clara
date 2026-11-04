package automations

import (
	"context"
	"fmt"
	"github.com/aristath/go-storage/records"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDispatchContinuesWhileAnAcknowledgementRecovers(t *testing.T) {
	engine := NewEngine()
	scope := newObject("directory", t.TempDir(), "userId", "user-1", "domain", "automations")
	for _, id := range []string{"first", "second"} {
		_, err := engine.Run(scope.Copy().Merge(newObject("op", "eventEnqueue", "event", newObject("id", id, "kind", "clara", "occurredAt", float64(1000), "payload", newObject()), "createdAt", float64(1000))))
		if err != nil {
			t.Fatal(err)
		}
	}
	var broken, repaired atomic.Bool
	path := filepath.Join(text(scope.Get("directory")), relativeRecord("events", "first"), "meta.json")
	original := recordWrite
	recordWrite = func(file string, record *Object) error {
		if file == path && obj(record.Get("value")).Get("deliveredAt") != nil && !repaired.Load() {
			broken.Store(true)
			return os.ErrPermission
		}
		return records.Write(file, record)
	}
	defer func() { engine.Close(); recordWrite = original }()
	runtime := newRuntime(engine, scope, context.Background())
	runtime.users["user-1"] = &runtimeUser{scope: scope}
	finished := make(chan struct{})
	go func() { runtime.dispatch(scope, float64(1000)); close(finished) }()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		repaired.Store(true)
		t.Fatal("A pending acknowledgement blocked the next event")
	}
	if !broken.Load() {
		t.Fatal("Storage failure was not exercised")
	}
	value, err := engine.Run(scope.Copy().Merge(newObject("op", "filesRead", "kind", "events", "id", "second")))
	if err != nil || obj(value).Get("deliveredAt") == nil {
		repaired.Store(true)
		t.Fatalf("Unrelated event did not finish: %v %v", value, err)
	}
	repaired.Store(true)
	drained := make(chan struct{})
	go func() { runtime.workers.Wait(); close(drained) }()
	select {
	case <-drained:
	case <-time.After(5 * time.Second):
		t.Fatal("Retained acknowledgement did not recover")
	}
	value, err = engine.Run(scope.Copy().Merge(newObject("op", "filesRead", "kind", "events", "id", "first")))
	if err != nil || obj(value).Get("deliveredAt") == nil {
		t.Fatalf("Acknowledgement was lost: %v %v", value, err)
	}
}

func TestRuntimeDispatchAndShutdownDrain(t *testing.T) {
	engine := NewEngine()
	defer engine.Close()
	scope := newObject("directory", t.TempDir(), "calendarConfig", "../../data/calendar.json", "callbackScope", "runtime-test", "userId", "user-1", "usersDirectory", t.TempDir(), "defaultUserId", "user-1")
	ctx := engine.callbacks.start("runtime-test")
	runtime := newRuntime(engine, scope, ctx)
	engine.Outbox = func(_ *Object, op string, _ *Object) (any, error) {
		if op == "pending" {
			return []any{}, nil
		}
		return nil, nil
	}
	rule := newObject("id", "11111111-1111-4111-8111-111111111111", "name", "Notify", "trigger", newObject("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", newObject("kind", "notify", "title", "Done", "body", "Hello"), "authority", "execution")
	for _, args := range []*Object{
		newObject("op", "ruleCreate", "input", rule),
		newObject("op", "eventEnqueue", "event", newObject("id", "event-1", "kind", "clara", "occurredAt", float64(time.Now().UnixMilli()), "payload", newObject("eventType", "chat.finished"))),
		newObject("op", "eventEnqueue", "event", newObject("id", "event-2", "kind", "clara", "occurredAt", float64(time.Now().UnixMilli()), "payload", newObject("eventType", "chat.finished"))),
	} {
		if _, err := engine.Run(scope.Copy().Merge(args)); err != nil {
			t.Fatal(err)
		}
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	var callsMu sync.Mutex
	calls := 0
	go func() {
		for {
			requests := engine.callbacks.poll(ctx, "runtime-test")
			if ctx.Err() != nil {
				return
			}
			for _, item := range requests {
				request := obj(item)
				value := any([]any{scope})
				if request.Get("kind") == "notify" {
					callsMu.Lock()
					calls++
					callsMu.Unlock()
					close(entered)
					<-release
					value = float64(41)
				}
				q := scope.Copy().Merge(newObject("id", request.Get("id"), "value", value))
				if err := engine.executor.returned(context.Background(), q); err != nil {
					t.Error(err)
					return
				}
				engine.callbacks.returned(q)
			}
		}
	}()
	go runtime.run()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("Notification did not start")
	}
	runtime.Stop()
	select {
	case <-runtime.done:
		t.Fatal("Shutdown abandoned an accepted action")
	default:
	}
	close(release)
	select {
	case <-runtime.done:
	case <-time.After(5 * time.Second):
		t.Fatal("Shutdown failed to drain")
	}
	engine.callbacks.stop("runtime-test")
	callsMu.Lock()
	defer callsMu.Unlock()
	if calls != 1 {
		t.Fatalf("Notification ran %d times", calls)
	}
	value, err := engine.Run(scope.Copy().Merge(newObject("op", "findRun", "ruleId", rule.Get("id"), "eventId", "event-1")))
	if err != nil || obj(value).Get("status") != "executed" {
		t.Fatalf("Run was not completed: %v %v", value, err)
	}
	value, err = engine.Run(scope.Copy().Merge(newObject("op", "eventPending")))
	if err != nil || len(arr(value)) != 1 || obj(obj(arr(value)[0]).Get("event")).Get("id") != "event-2" {
		t.Fatalf("Shutdown lost or admitted pending work: %v %v", value, err)
	}
}

func TestDispatchFailureBackoffAndRepair(t *testing.T) {
	engine := NewEngine()
	defer engine.Close()
	scope := newObject("directory", t.TempDir(), "domain", "automations", "userId", "user-1")
	call := func(op string, args *Object) any {
		t.Helper()
		value, err := engine.Run(scope.Copy().Merge(args).Merge(newObject("op", op)))
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	call("rulePut", newObject("rule", newObject("id", "damaged-rule", "archivedAt", nil)))
	call("eventEnqueue", newObject("event", newObject("id", "repair-event", "kind", "clara", "occurredAt", float64(1000), "payload", newObject()), "createdAt", float64(1000)))
	runtime := newRuntime(engine, scope, context.Background())
	runtime.users["user-1"] = &runtimeUser{scope: scope}
	runtime.dispatch(scope, float64(time.Now().UnixMilli()))
	runtime.workers.Wait()
	saved := obj(call("filesRead", newObject("kind", "events", "id", "repair-event")))
	if saved.Get("attempts") != float64(1) || saved.Get("deliveredAt") != nil || num(saved.Get("nextAttemptAt")) <= float64(time.Now().UnixMilli()) {
		t.Fatalf("Failure was not retained for retry: %v", saved)
	}
	call("filesRemove", newObject("kind", "rules", "id", "damaged-rule"))
	runtime.dispatch(scope, num(saved.Get("nextAttemptAt")))
	runtime.workers.Wait()
	saved = obj(call("filesRead", newObject("kind", "events", "id", "repair-event")))
	if saved.Get("deliveredAt") == nil {
		t.Fatalf("Repaired event was not delivered: %v", saved)
	}
}

func TestShutdownCancelsScheduleCalculations(t *testing.T) {
	engine := NewEngine()
	defer engine.Close()
	scope := newObject("directory", t.TempDir(), "calendarConfig", "../../data/calendar.json", "userId", "user-1")
	_, err := engine.Run(scope.Copy().Merge(newObject("op", "ruleCreate", "input", newObject("id", "11111111-1111-4111-8111-111111111111", "name", "Calendar", "trigger", newObject("kind", "calendar", "event", "starting"), "action", newObject("kind", "record"), "authority", "observation"))))
	if err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	engine.Occurrences = func(ctx context.Context, _ *Object) (*Object, error) {
		close(entered)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	runtime := newRuntime(engine, scope, context.Background())
	runtime.users["user-1"] = &runtimeUser{scope: scope}
	runtime.launch("schedule:user-1", func() bool { return runtime.schedule(scope, float64(time.Now().UnixMilli()), 0) })
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("Schedule calculation did not start")
	}
	runtime.Stop()
	done := make(chan struct{})
	go func() { runtime.workers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Stopped schedule calculation was left running")
	}
}

func TestOutboxBatchIsPagingAndWakeFollowsSlotRelease(t *testing.T) {
	e := NewEngine()
	defer e.Close()
	scope := newObject("directory", t.TempDir(), "domain", "automations", "userId", "user-1")
	request(t, e, text(scope.Get("directory")), "filesBegin")
	for i := 0; i < 201; i++ {
		request(t, e, text(scope.Get("directory")), "eventEnqueue", "event", newObject("id", fmt.Sprintf("event-%03d", i), "kind", "clara", "occurredAt", float64(1000), "payload", newObject()), "createdAt", float64(1000))
	}
	prepared := request(t, e, text(scope.Get("directory")), "filesPrepare")
	request(t, e, text(scope.Get("directory")), "filesCommitPrepared", "prepared", prepared)
	runtime := newRuntime(e, scope, context.Background())
	runtime.users["user-1"] = &runtimeUser{scope: scope}
	for i, want := range []bool{true, true, false} {
		if again := runtime.dispatch(scope, float64(1000)); again != want {
			t.Fatalf("Batch %d: rescan=%v want %v", i, again, want)
		}
		runtime.workers.Wait()
	}
	if rows := arr(request(t, e, text(scope.Get("directory")), "eventPending", "now", float64(1000))); len(rows) != 0 {
		t.Fatalf("Batch capped delivery: %d pending", len(rows))
	}
	runtime.launch("source:batch", func() bool { return true })
	select {
	case <-runtime.wake:
	case <-time.After(5 * time.Second):
		t.Fatal("Full batch did not wake dispatch")
	}
	runtime.mu.Lock()
	busy := runtime.busy["source:batch"]
	runtime.mu.Unlock()
	if busy {
		t.Fatal("Wake raced ahead of source release")
	}
	runtime.workers.Wait()
}

func TestNativeScheduleWaitsForCoreTransactions(t *testing.T) {
	for _, prepared := range []bool{false, true} {
		t.Run(fmt.Sprint(prepared), func(t *testing.T) {
			e := NewEngine()
			defer e.Close()
			root := t.TempDir()
			rule := seed(t, e, root)
			request(t, e, root, "filesBegin")
			request(t, e, root, "rulePut", "rule", rule)
			var frame any
			if prepared {
				frame = request(t, e, root, "filesPrepare")
				if admitted := request(t, e, root, "filesBegin"); admitted != false {
					t.Fatal("Another writer entered before prepared publication")
				}
			}
			q := newObject("directory", root, "op", "schedule", "now", float64(1000), "catchupMs", float64(1000), "maxRescanMs", float64(1000))
			if _, err := e.Schedule(context.Background(), q); err == nil || !storageError(err) {
				t.Fatalf("Uncommitted Core state was observed: %v", err)
			}
			if prepared {
				request(t, e, root, "filesCommitPrepared", "prepared", frame)
			} else {
				request(t, e, root, "filesAbort")
			}
			if _, err := e.Schedule(context.Background(), q); err != nil {
				t.Fatalf("Committed Core state stayed blocked: %v", err)
			}
		})
	}
}

func TestRecoveryReadFailureDoesNotHoldShutdown(t *testing.T) {
	e := NewEngine()
	defer e.Close()
	root := filepath.Join(t.TempDir(), "automations")
	seed(t, e, root)
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	defer os.Rename(root+"-offline", root)
	runtime := newRuntime(e, newObject("directory", root), context.Background())
	done := make(chan error, 1)
	runtime.launch("recover", func() bool { done <- e.executor.Recover(runtime.ctx, runtime.scope, nil, func(error) {}); return false })
	runtime.Stop()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("Unavailable inventory was accepted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("A read-only recovery scan kept shutdown waiting")
	}
	runtime.workers.Wait()
}
