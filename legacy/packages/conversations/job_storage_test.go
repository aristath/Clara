package conversations

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobHostRepairsCheckpointStorageWithoutRepeatingPendingWork(t *testing.T) {
	for _, kind := range []string{"conversation", "standalone"} {
		for _, operation := range []string{"read", "write"} {
			for _, fault := range []string{"permissions", "metadata", "file"} {
				t.Run(fmt.Sprintf("%s/%s/%s", kind, operation, fault), func(t *testing.T) {
					var executions, polls atomic.Int32
					failed := make(chan *Object, 1)
					var directory, path, original, id string
					var profile *JobExecutor
					host, profile := executionFixture(t, JobEffects{
						Execute: func(context.Context, *Object) (any, error) {
							executions.Add(1)
							return nil, errors.New("must not replay pending work")
						},
						Poll: func(context.Context, *Object) (*Object, error) {
							first := polls.Add(1) == 1
							if first {
								if fault == "permissions" {
									target, mode := path, os.FileMode(0)
									if operation == "write" {
										target, mode = directory, 0500
									}
									if err := os.Chmod(target, mode); err != nil {
										return nil, err
									}
									defer func() { _ = os.Chmod(path, 0600); _ = os.Chmod(directory, 0700) }()
								} else {
									damaged := "Interrupted file edit"
									if fault == "metadata" {
										damaged = strings.Replace(original, `"status":"pending"`, `"status":"damaged"`, 1)
									}
									if err := os.WriteFile(path, []byte(damaged), 0600); err != nil {
										return nil, err
									}
									defer func() { _ = os.WriteFile(path, []byte(original), 0600) }()
								}
							}
							method, args := "readCheckpoint", []any{id, "iterations/0/meta.json"}
							if operation == "write" {
								method, args = "saveCheckpoint", []any{id, New("iterations/0/meta.json", New("index", float64(0), "status", "running"))}
							}
							// Inspect the existing native envelope as well as the host's retry. The
							// errno is supplied by the storage owner, never guessed from a tool error.
							reply := profile.host.owner.JobCall(New("root", profile.root, "method", method, "args", args, "now", float64(time.Now().UnixMilli())))
							if reply.Get("error") != nil {
								if first {
									failed <- reply
								}
								if reply.Get("storage") == true {
									return nil, jobStorage(str(reply.Get("error")))
								}
								return nil, errors.New(str(reply.Get("error")))
							}
							return New("ok", true, "text", "Completed existing work"), nil
						},
					}, 1)
					input := executionInput("workflow").Merge(New("name", "repeat"))
					if kind == "standalone" {
						obj(input.Get("owner")).Del("sessionId")
					}
					job := enqueueExecution(t, profile, input)
					id = str(job.Get("id"))
					if _, err := profile.call("claim", id); err != nil {
						t.Fatal(err)
					}
					if _, err := profile.call("pending", id, []any{New("kind", "workflow", "id", id)}, New("ok", true, "text", "Already accepted")); err != nil {
						t.Fatal(err)
					}
					if _, err := profile.call("saveCheckpoint", id, New("iterations/0/meta.json", New("index", float64(0), "status", "queued"))); err != nil {
						t.Fatal(err)
					}
					directory = filepath.Join(filepath.Dir(profile.root), "chats")
					path = filepath.Join(directory, "chat.md")
					if kind == "standalone" {
						directory = profile.root
						path = filepath.Join(directory, id+".md")
					}
					bytes, err := os.ReadFile(path)
					if err != nil {
						t.Fatal(err)
					}
					original = string(bytes)
					t.Cleanup(func() { _ = os.Chmod(directory, 0700); _ = os.Chmod(path, 0600) })
					if err := profile.Tick(); err != nil {
						t.Fatal(err)
					}
					select {
					case reply := <-failed:
						if reply.Get("storage") != true || fault == "permissions" && num(reply.Get("errno")) != -float64(syscall.EACCES) {
							t.Fatal("checkpoint error lost its recovery classification", string(Encode(reply)))
						}
					case <-time.After(2 * time.Second):
						t.Fatal("checkpoint fault was not exercised")
					}
					deadline := time.Now().Add(2 * time.Second)
					for {
						host.mu.Lock()
						due, active := profile.polls[id], profile.active[id] != nil
						host.mu.Unlock()
						if due != 0 && !active {
							break
						}
						if time.Now().After(deadline) {
							t.Fatal("recoverable checkpoint error did not retain a retry")
						}
						time.Sleep(time.Millisecond)
					}
					row, err := profile.call("getMetadata", id)
					if err != nil || obj(row).Get("status") != "pending" {
						t.Fatal("checkpoint fault discarded original pending work", string(Encode(row)), err)
					}
					failures, err := profile.call("failures")
					if err != nil || len(arr(failures)) != 0 {
						t.Fatal("storage fault created a tool failure", string(Encode(failures)), err)
					}
					host.mu.Lock()
					profile.polls[id] = float64(time.Now().UnixMilli() - 1)
					host.mu.Unlock()
					completed := awaitExecution(t, profile, id)
					if completed.Get("status") != "succeeded" || obj(completed.Get("result")).Get("text") != "Completed existing work" || polls.Load() != 2 || executions.Load() != 0 {
						t.Fatal("storage repair replayed work or lost its result", string(Encode(completed)), polls.Load(), executions.Load())
					}
				})
			}
		}
	}
}

func TestJobHostToolPermissionErrorIsNotAnUnavailableJobStore(t *testing.T) {
	failure := &os.PathError{Op: "open", Path: "tool-target", Err: syscall.EACCES}
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) { executions.Add(1); return nil, failure }}, 1)
	job := enqueueExecution(t, profile, executionInput("permission-failure").Merge(New("name", "generate_image")))
	completed := awaitExecution(t, profile, str(job.Get("id")))
	if completed.Get("status") != "failed" || obj(completed.Get("result")).Get("text") != failure.Error() || executions.Load() != 1 {
		t.Fatal("genuine tool failure entered storage recovery", string(Encode(completed)), executions.Load())
	}
}

func TestJobHostDoesNotExecuteUntilItsAdmissionCanBeSaved(t *testing.T) {
	var executions atomic.Int32
	_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", "one image"), nil
	}}, 1)
	directory := filepath.Join(filepath.Dir(profile.root), "chats")
	if err := os.Chmod(directory, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(directory, 0700) })
	input := executionInput("acceptance").Merge(New("name", "generate_image"))
	if _, err := profile.Enqueue(input); err == nil {
		t.Fatal("unwritable admission was accepted")
	}
	jobs, err := profile.call("listMetadata")
	if err != nil || len(arr(jobs)) != 0 || executions.Load() != 0 {
		t.Fatal("failed admission created runnable work", string(Encode(jobs)), executions.Load(), err)
	}
	if err := os.Chmod(directory, 0700); err != nil {
		t.Fatal(err)
	}
	first := enqueueExecution(t, profile, input)
	second := enqueueExecution(t, profile, input)
	result := awaitExecution(t, profile, str(first.Get("id")))
	if first.Get("id") != second.Get("id") || obj(result.Get("result")).Get("text") != "one image" || executions.Load() != 1 {
		t.Fatal("repaired admission duplicated its action", string(Encode(result)), executions.Load())
	}
}

func TestJobHostWaitKeepsItsCallerThroughUnreadableStorage(t *testing.T) {
	for _, kind := range []string{"conversation", "standalone"} {
		t.Run(kind, func(t *testing.T) {
			held, started := make(chan struct{}), make(chan struct{}, 1)
			release := sync.OnceFunc(func() { close(held) })
			var executions atomic.Int32
			_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
				executions.Add(1)
				started <- struct{}{}
				<-held
				return New("ok", true, "text", "Executed once"), nil
			}}, 1)
			t.Cleanup(release)
			request := executionInput("waiting")
			if kind == "standalone" {
				obj(request.Get("owner")).Del("sessionId")
			}
			job := enqueueExecution(t, profile, request)
			id := str(job.Get("id"))
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			executionStarted(t, started)
			path := filepath.Join(filepath.Dir(profile.root), "chats", "chat.md")
			if kind == "standalone" {
				path = filepath.Join(profile.root, id+".md")
			}
			t.Cleanup(func() { _ = os.Chmod(path, 0600) })
			if err := os.Chmod(path, 0); err != nil {
				t.Fatal(err)
			}
			if _, err := profile.call("getMetadata", id); err == nil {
				t.Fatal("source fault was not exercised")
			}
			result := make(chan *Object, 1)
			failed := make(chan error, 1)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			go func() {
				job, err := profile.Wait(ctx, id)
				if err != nil {
					failed <- err
				} else {
					result <- job
				}
			}()
			select {
			case row := <-result:
				t.Fatal("unreadable work became completion", string(Encode(row)))
			case err := <-failed:
				t.Fatal("recoverable read rejected its original caller", err)
			case <-time.After(50 * time.Millisecond):
			}
			if err := os.Chmod(path, 0600); err != nil {
				t.Fatal(err)
			}
			release()
			select {
			case row := <-result:
				if row.Get("status") != "succeeded" || obj(row.Get("result")).Get("text") != "Executed once" || executions.Load() != 1 {
					t.Fatal("source repair lost or repeated accepted work", string(Encode(row)), executions.Load())
				}
			case err := <-failed:
				t.Fatal(err)
			case <-ctx.Done():
				t.Fatal("caller did not recover with its source")
			}
		})
	}
}

func TestJobHostUnavailableStorageDoesNotTrapAnAbandonedWait(t *testing.T) {
	for _, mode := range []string{"timeout", "abort"} {
		t.Run(mode, func(t *testing.T) {
			var executions atomic.Int32
			_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
				executions.Add(1)
				return New("ok", true, "text", "Executed once"), nil
			}}, 1)
			job := enqueueExecution(t, profile, executionInput("waiting"))
			id := str(job.Get("id"))
			path := filepath.Join(filepath.Dir(profile.root), "chats", "chat.md")
			t.Cleanup(func() { _ = os.Chmod(path, 0600) })
			if err := os.Chmod(path, 0); err != nil {
				t.Fatal(err)
			}
			ctx, abort := context.WithCancelCause(context.Background())
			defer abort(nil)
			var stop context.CancelFunc
			if mode == "timeout" {
				ctx, stop = context.WithTimeout(ctx, 50*time.Millisecond)
				defer stop()
			}
			stopped := make(chan error, 1)
			go func() { _, err := profile.Wait(ctx, id); stopped <- err }()
			if mode == "abort" {
				time.Sleep(25 * time.Millisecond)
				abort(errors.New("Caller stopped waiting"))
			}
			select {
			case err := <-stopped:
				expected := "Caller stopped waiting"
				if mode == "timeout" {
					expected = "waiting timed out"
				}
				if err == nil || !strings.Contains(err.Error(), expected) {
					t.Fatal("caller observation lost its cancellation", err)
				}
			case <-time.After(time.Second):
				t.Fatal("source outage trapped an abandoned caller")
			}
			// Wait may have kicked a native scheduler pass just before its caller
			// stopped observing. Let that pass see the outage before repairing it.
			profile.tickMu.Lock()
			if err := os.Chmod(path, 0600); err != nil {
				profile.tickMu.Unlock()
				t.Fatal(err)
			}
			row, err := profile.call("getMetadata", id)
			profile.tickMu.Unlock()
			if err != nil || obj(row).Get("status") != "queued" || executions.Load() != 0 {
				t.Fatal("abandoning wait changed its queued job", string(Encode(row)), executions.Load(), err)
			}
			if awaitExecution(t, profile, id).Get("status") != "succeeded" || executions.Load() != 1 {
				t.Fatal("original queued work did not resume")
			}
		})
	}
}

func TestJobHostUnreadableChatWithholdsResourcesButNotIndependentWork(t *testing.T) {
	var executions atomic.Int32
	host, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
		executions.Add(1)
		return New("ok", true, "text", "finished"), nil
	}}, 1)
	free := enqueueExecution(t, profile, executionInput("free"))
	gpu := enqueueExecution(t, profile, executionInput("gpu").Merge(New("resources", []any{"gpu"})))
	directory := filepath.Join(filepath.Dir(profile.root), "chats")
	unrelated := testChat()
	obj(unrelated.Get("metadata")).Set("id", "unrelated")
	obj(arr(unrelated.Get("messages"))[0]).Set("session_id", "unrelated")
	if _, err := Write(directory, unrelated, true, "", ""); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "unrelated.md")
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.WriteFile(path, original, 0600) })
	if err := os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	// The predecessor reopens its inventory here. Reopen the same native
	// inventory with the owner's retained observations, before any dispatch.
	jobTestValue(t, profile.root, "close")
	if awaitExecution(t, profile, str(free.Get("id"))).Get("status") != "succeeded" {
		t.Fatal("unrelated damage stopped healthy work")
	}
	row, err := profile.call("getMetadata", gpu.Get("id"))
	if err != nil || obj(row).Get("status") != "queued" || host.resourcesAvailable() {
		t.Fatal("unreadable inventory permitted shared-resource dispatch", string(Encode(row)), err)
	}
	input := executionInput("blocked")
	obj(input.Get("owner")).Set("sessionId", "unrelated")
	if _, err := profile.Enqueue(input); err == nil || !strings.Contains(err.Error(), "unreadable") {
		t.Fatal("unreadable owner became an empty conversation", err)
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if awaitExecution(t, profile, str(gpu.Get("id"))).Get("status") != "succeeded" || executions.Load() != 2 || !host.resourcesAvailable() {
		t.Fatal("inventory repair did not restore original work", executions.Load())
	}
}

func TestJobHostRestoresEveryKnownInventoryBeforeResourceDispatch(t *testing.T) {
	for _, kind := range []string{"conversation", "standalone", "unreadable"} {
		t.Run(kind, func(t *testing.T) {
			old, damaged := executionFixture(t, JobEffects{}, 1)
			request := executionInput("ongoing")
			if kind == "standalone" {
				obj(request.Get("owner")).Del("sessionId")
			}
			accepted := enqueueExecution(t, damaged, request)
			id := str(accepted.Get("id"))
			if _, err := damaged.call("claim", id); err != nil {
				t.Fatal(err)
			}
			if _, err := damaged.call("pending", id, []any{New("kind", "sentinel_run", "id", "already-running")}, New("ok", true, "text", "Accepted remotely")); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(filepath.Dir(damaged.root), "chats", "chat.md")
			if kind == "standalone" {
				path = filepath.Join(damaged.root, id+".md")
			}
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.WriteFile(path, original, 0600) })
			switch kind {
			case "standalone":
				err = os.Remove(path)
			case "unreadable":
				err = os.WriteFile(path, []byte("damaged"), 0600)
			default:
				directory := filepath.Dir(path)
				var document *Object
				document, err = Read(directory, "chat")
				if err == nil {
					chat := obj(document.Get("chat"))
					obj(chat.Get("actions")).Del(id)
					_, err = Write(directory, chat, false, "", "")
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			other, err := old.Profile("user-1", jobTestRoot(t))
			if err != nil {
				t.Fatal(err)
			}
			shared := enqueueExecution(t, other, executionInput("gpu").Merge(New("resources", []any{"gpu"})))
			free := enqueueExecution(t, other, executionInput("free"))
			checkpoint := old.owner.Checkpoint()
			if err := old.Detach(context.Background()); err != nil {
				t.Fatal(err)
			}
			jobTestValue(t, damaged.root, "close")
			jobTestValue(t, other.root, "close")
			owner := &Owner{}
			owner.Observe(checkpoint)
			var executions atomic.Int32
			recovered := NewJobHost(owner, JobEffects{Execute: func(context.Context, *Object) (any, error) {
				executions.Add(1)
				return New("ok", true, "text", "Other work finished"), nil
			}}, old.facts, 1)
			t.Cleanup(func() { _ = recovered.Detach(context.Background()) })
			healthy, err := recovered.Profile(other.user, other.root)
			if err != nil {
				t.Fatal(err)
			}
			broken, err := recovered.Profile(damaged.user, damaged.root)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := healthy.call("getMetadata", shared.Get("id")); err != nil {
				t.Fatal(err)
			}
			// Check the global barrier before any read of the unavailable job.
			if recovered.resourcesAvailable() {
				t.Fatal("an unread profile's unavailable work became empty after replacement")
			}
			if _, err := broken.call("getMetadata", id); err == nil {
				t.Fatal("missing accepted work lost its original guard")
			}
			if _, err := broken.Enqueue(request); err == nil {
				t.Fatal("missing accepted identity admitted a duplicate")
			}
			awaitExecution(t, healthy, str(free.Get("id")))
			row, err := healthy.call("getMetadata", shared.Get("id"))
			if err != nil || obj(row).Get("status") != "queued" || executions.Load() != 1 {
				t.Fatal("damaged profile blocked healthy work or released shared resources", string(Encode(row)), executions.Load(), err)
			}
			if err := os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			row, err = broken.call("get", id)
			if err != nil || obj(row).Get("status") != "pending" || str(obj(arr(obj(row).Get("external"))[0]).Get("id")) != "already-running" {
				t.Fatal("repair did not restore the original accepted handle", string(Encode(row)), err)
			}
			if same := enqueueExecution(t, broken, request); same.Get("id") != id {
				t.Fatal("repair replaced the original identity")
			}
			if awaitExecution(t, healthy, str(shared.Get("id"))).Get("status") != "succeeded" || executions.Load() != 2 || !recovered.resourcesAvailable() {
				t.Fatal("repaired inventory did not release healthy original work", executions.Load())
			}
		})
	}
}

func TestUndeliveredCompletionCannotDisappearAsRetiredHistory(t *testing.T) {
	root := jobTestRoot(t)
	input := jobTestInput()
	obj(input.Get("owner")).Del("sessionId")
	job := obj(jobTestValue(t, root, "create", input))
	id := str(job.Get("id"))
	original := New("ok", true, "text", "Accepted result awaiting delivery")
	jobTestValue(t, root, "finish", id, "succeeded", original)
	path := filepath.Join(root, id+".md")
	bytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	reply, err := jobTestRequest(root, "getMetadata", id)
	if err != nil || reply.Get("error") == nil || reply.Get("storage") != true {
		t.Fatal("undelivered completion became empty or non-recoverable", reply, err)
	}
	if err := os.WriteFile(path, bytes, 0600); err != nil {
		t.Fatal(err)
	}
	if result := jobTestValue(t, root, "getResult", id); !j.DeepEqual(result, original) {
		t.Fatal("repair lost accepted output", result)
	}
	jobTestValue(t, root, "markDelivered", id)
	if row := obj(jobTestValue(t, root, "getMetadata", id)); row != nil {
		t.Fatal("delivered completion did not retire", row)
	}
}
