package conversations

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobHostProtectedShutdownPreservesTheOriginalInvocation(t *testing.T) {
	for _, name := range []string{"mcp__songya__save_memory", "mcp__songya__save_entity", "mcp__songya__save_topic", "mcp__songya__save_story", "run_playbook", "generate_image", "edit_image", "generate_video", "image_render", "video_render"} {
		t.Run(name, func(t *testing.T) {
			started := make(chan struct{}, 1)
			var calls atomic.Int32
			tool := name
			host, profile := executionFixture(t, JobEffects{
				Execute: func(ctx context.Context, job *Object) (any, error) {
					if calls.Add(1) == 1 {
						started <- struct{}{}
						<-ctx.Done()
						return nil, context.Cause(ctx)
					}
					return New("ok", true, "text", "Original receipt recovered"), nil
				},
			}, 1)
			host.facts.Set("songyaWrites", []any{"mcp__songya__save_memory", "mcp__songya__save_entity", "mcp__songya__save_topic", "mcp__songya__save_story"})
			input := executionInput("songya-original").Merge(New("name", tool, "args", New("append", "Precious words")))
			job := enqueueExecution(t, profile, input)
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			executionStarted(t, started)
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			if err := host.Stop(ctx); err != nil {
				t.Fatal(err)
			}
			saved, err := profile.call("get", job.Get("id"))
			if err != nil || obj(saved).Get("status") != "running" || obj(saved).Get("cancelRequested") == true {
				t.Fatal("shutdown discarded accepted protected work", string(Encode(saved)), err)
			}
			recovered := NewJobHost(host.owner, host.effects, host.facts, 1)
			t.Cleanup(func() { _ = recovered.Stop(context.Background()) })
			next, err := recovered.Profile(profile.user, profile.root)
			if err != nil {
				t.Fatal(err)
			}
			if err := next.Recover(); err != nil {
				t.Fatal(err)
			}
			if err := next.Tick(); err != nil {
				t.Fatal(err)
			}
			completed := awaitExecution(t, next, str(job.Get("id")))
			if completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "Original receipt recovered" || calls.Load() != 2 {
				t.Fatal("original protected invocation did not recover", string(Encode(completed)), calls.Load())
			}
			for _, field := range []string{"id", "callId", "args", "owner"} {
				if !j.DeepEqual(completed.Get(field), job.Get(field)) {
					t.Fatalf("recovery changed %s", field)
				}
			}
		})
	}
}

func TestJobHostRepeatedUnsubscribeKeepsTheCurrentWaiter(t *testing.T) {
	_, profile := executionFixture(t, JobEffects{}, 1)
	job := enqueueExecution(t, profile, executionInput("listeners"))
	id := str(job.Get("id"))
	old, stopOld := profile.subscribe(id)
	stopOld()
	current, stopCurrent := profile.subscribe(id)
	defer stopCurrent()
	stopOld()
	if _, err := profile.call("finish", id, "succeeded", New("ok", true, "text", "Completed once")); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-current:
		if result.Get("id") != id || result.Get("status") != "succeeded" || !j.DeepEqual(result.Get("result"), New("ok", true, "text", "Completed once")) {
			t.Fatal("current waiter received a different result", string(Encode(result)))
		}
	default:
		t.Fatal("old unsubscribe removed the current waiter")
	}
	select {
	case result := <-old:
		t.Fatal("unsubscribed waiter received completion", string(Encode(result)))
	default:
	}
}

func TestJobHostKeepsPartialProviderDataAndAcceptedStatus(t *testing.T) {
	data := New("success", false, "results", []any{New("id", "saved", "success", true), New("id", "rejected", "success", false)})
	for _, test := range []struct {
		name     string
		raw      any
		expected *Object
	}{
		{"typed-partial", New("ok", true, "text", "Native output", "data", data), New("ok", false, "text", "Native output", "data", data.Copy().Merge(New("partialOutcome", true)))},
		{"encoded-partial", `{"results":[{"ok":true,"id":"saved"},{"success":false,"error":"rejected"}]}`, New("ok", false, "text", `{"results":[{"ok":true,"id":"saved"},{"success":false,"error":"rejected"}]}`, "data", New("results", []any{New("ok", true, "id", "saved"), New("success", false, "error", "rejected")}, "partialOutcome", true))},
		{"accepted", `{"status":"queued"}`, New("ok", true, "text", `{"status":"queued"}`, "data", New("status", "queued"))},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) { return test.raw, nil }}, 1)
			job := enqueueExecution(t, profile, executionInput(test.name))
			result := awaitExecution(t, profile, str(job.Get("id")))
			if !j.DeepEqual(result.Get("result"), test.expected) {
				t.Fatal("canonical provider data changed", string(Encode(result)))
			}
		})
	}
}

func TestJobHostWaitReturnsTheActualProviderResult(t *testing.T) {
	for _, name := range []string{"mcp__songya__save_memory", "mcp__songya__save_entity", "mcp__songya__save_topic", "mcp__songya__save_story", "generate_image", "generate_speech", "mcp__example__write"} {
		for _, path := range []string{"dispatch", "wait"} {
			t.Run(name+"/"+path, func(t *testing.T) {
				started, held := make(chan struct{}, 1), make(chan struct{})
				release := sync.OnceFunc(func() { close(held) })
				raw := New("ok", true, "text", "Memory saved.", "data", New("id", "saved-memory"))
				var calls atomic.Int32
				_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
					calls.Add(1)
					started <- struct{}{}
					<-held
					return raw, nil
				}}, 1)
				t.Cleanup(release)
				input := executionInput("actual-result").Merge(New("name", name))
				ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				defer cancel()
				completed := make(chan *Object, 1)
				failed := make(chan error, 1)
				go func() {
					var job *Object
					var err error
					if path == "dispatch" {
						job, err = profile.Dispatch(ctx, input)
					} else {
						job, err = profile.Enqueue(input)
						if err == nil {
							duplicate, duplicateErr := profile.Enqueue(input)
							if duplicateErr != nil || duplicate.Get("id") != job.Get("id") || job.Get("status") != "queued" {
								err = errors.New("durable admission was repeated or waited for execution")
							}
						}
						if err == nil {
							job, err = profile.Wait(ctx, str(job.Get("id")))
						}
					}
					if err != nil {
						failed <- err
						return
					}
					completed <- job
				}()
				executionStarted(t, started)
				select {
				case value := <-completed:
					t.Fatal("acceptance was returned as completion", string(Encode(value)))
				case err := <-failed:
					t.Fatal(err)
				default:
				}
				release()
				select {
				case value := <-completed:
					if value.Get("status") != "succeeded" || !j.DeepEqual(value.Get("result"), raw) || calls.Load() != 1 {
						t.Fatal("actual provider result changed", string(Encode(value)), calls.Load())
					}
				case err := <-failed:
					t.Fatal(err)
				case <-ctx.Done():
					t.Fatal("completion was not delivered")
				}
			})
		}
	}
}

func TestJobHostWaitingPlaybooksDoNotUseOrdinarySlots(t *testing.T) {
	held, started := make(chan struct{}), make(chan struct{}, 8)
	release := sync.OnceFunc(func() { close(held) })
	var calls atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(_ context.Context, job *Object) (any, error) {
		calls.Add(1)
		if job.Get("name") == "run_playbook" {
			started <- struct{}{}
			<-held
			return New("ok", true, "text", "saved"), nil
		}
		release()
		return New("ok", true, "text", "child finished"), nil
	}}, 1)
	t.Cleanup(release)
	parents := []*Object{}
	for index := range 8 {
		parents = append(parents, enqueueExecution(t, profile, executionInput(string(Encode(index))).Merge(New("name", "run_playbook"))))
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	for range parents {
		executionStarted(t, started)
	}
	child := enqueueExecution(t, profile, executionInput("child").Merge(New("name", "read_file")))
	if completed := awaitExecution(t, profile, str(child.Get("id"))); obj(completed.Get("result")).Get("text") != "child finished" {
		t.Fatal("waiting coordinators blocked the ordinary child", string(Encode(completed)))
	}
	for _, job := range parents {
		if completed := awaitExecution(t, profile, str(job.Get("id"))); completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "saved" {
			t.Fatal("waiting playbook did not settle", string(Encode(completed)))
		}
	}
	if calls.Load() != 9 {
		t.Fatal("coordinator or child execution repeated", calls.Load())
	}
}

func TestJobHostPartialFailureWaitsForItsDurableAcknowledgement(t *testing.T) {
	var calls atomic.Int32
	raw := New("ok", false, "text", "Speech saved; playback failed.", "data", New("partialOutcome", true), "attachments", []any{New("assetId", "saved-speech")})
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		calls.Add(1)
		return raw, nil
	}}, 1)
	job := enqueueExecution(t, profile, executionInput("partial"))
	id := str(job.Get("id"))
	completed, unsubscribe := profile.subscribe(id)
	defer unsubscribe()
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	executionStatus(t, profile, id, "failed")
	source := filepath.Join(filepath.Dir(profile.root), "chats")
	if err := os.Rename(source, source+"-held"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(source+"-held", source) })
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	received, failed := make(chan *Object, 1), make(chan error, 1)
	go func() {
		value, err := profile.wait(ctx, id, completed, false)
		if err != nil {
			failed <- err
		} else {
			received <- value
		}
	}()
	select {
	case value := <-received:
		t.Fatal("failure was returned before its acknowledgement could be saved", string(Encode(value)))
	case err := <-failed:
		t.Fatal(err)
	case <-time.After(50 * time.Millisecond):
	}
	if err := os.Rename(source+"-held", source); err != nil {
		t.Fatal(err)
	}
	select {
	case value := <-received:
		if !j.DeepEqual(value.Get("result"), raw) || calls.Load() != 1 {
			t.Fatal("acknowledgement recovery changed the partial outcome", string(Encode(value)), calls.Load())
		}
	case err := <-failed:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal("failure acknowledgement did not recover")
	}
	if events, err := profile.call("failures"); err != nil || len(arr(events)) != 0 {
		t.Fatal("acknowledged failure remained pending", string(Encode(events)), err)
	}
}

func TestJobHostWaiterReceivesResultBeforeDeliveryRetiresIt(t *testing.T) {
	var executions, deliveries atomic.Int32
	projectionFailure := errors.New("Temporary result projection failure")
	_, profile := executionFixture(t, JobEffects{
		Execute: func(context.Context, *Object) (any, error) {
			executions.Add(1)
			return New("ok", true, "text", "One generation"), nil
		},
		Deliver: func(context.Context, *Object) (bool, error) {
			if deliveries.Add(1) == 1 {
				return false, projectionFailure
			}
			return true, nil
		},
	}, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	input := executionInput("wait-before-retire")
	input.Set("owner", obj(input.Get("owner")).Without("sessionId", "messageId"))
	job, err := profile.Dispatch(ctx, input)
	if err != nil || obj(job.Get("result")).Get("text") != "One generation" {
		t.Fatal("delivery retired the result before its caller received it", string(Encode(job)), err)
	}
	for {
		if err := profile.Tick(); err != nil && !errors.Is(err, projectionFailure) {
			t.Fatal(err)
		}
		row, err := profile.call("getMetadata", job.Get("id"))
		if err != nil {
			t.Fatal(err)
		}
		if row == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("result delivery did not recover")
		case <-time.After(time.Millisecond):
		}
	}
	if executions.Load() != 1 || deliveries.Load() != 2 {
		t.Fatal("delivery recovery repeated or lost completed work", executions.Load(), deliveries.Load())
	}
	if row, err := profile.call("files.byCall", "run:wait-before-retire", nil); err != nil || row != nil {
		t.Fatal("retirement kept a stale invocation index", string(Encode(row)), err)
	}
}

func TestJobHostRetiredPrerequisiteKeepsItsDependentRunnable(t *testing.T) {
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(_ context.Context, job *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", job.Get("callId")), nil
	}}, 1)
	input := executionInput("first")
	input.Set("owner", obj(input.Get("owner")).Without("sessionId", "messageId"))
	first := enqueueExecution(t, profile, input)
	next := enqueueExecution(t, profile, input.Copy().Merge(New("callId", "Next", "dependencies", []any{first.Get("id")})))
	if _, err := profile.call("finish", first.Get("id"), "succeeded", New("ok", true, "text", "done")); err != nil {
		t.Fatal(err)
	}
	if _, err := profile.call("markDelivered", first.Get("id")); err != nil {
		t.Fatal(err)
	}
	if row, err := profile.call("getMetadata", first.Get("id")); err != nil || row != nil {
		t.Fatal("prerequisite was not retired", string(Encode(row)), err)
	}
	if row, err := profile.call("getMetadata", next.Get("id")); err != nil || len(arr(obj(row).Get("dependencies"))) != 0 {
		t.Fatal("retirement left its dependent blocked", string(Encode(row)), err)
	}
	completed := awaitExecution(t, profile, str(next.Get("id")))
	if obj(completed.Get("result")).Get("text") != "Next" || executions.Load() != 1 {
		t.Fatal("dependent work was lost or its prerequisite repeated", string(Encode(completed)), executions.Load())
	}
}
