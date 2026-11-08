package playbooks

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func hostTestStep() *Object {
	return j.New("id", "action", "label", "Action", "type", "shell", "config", j.New("command", "unused"))
}

// Preserve the original TypeScript driver publication and recovery assertions.
// Core integration tests separately exercise actual capabilities and process loss.
func TestExecutionHostPublicationBeforeDispatch(t *testing.T) {
	cwd := t.TempDir()
	input := j.New("steps", []any{hostTestStep()}, "runId", "publication", "cwd", cwd)
	stopped := errors.New("canonical publication unavailable")
	dispatched, closed := 0, false
	host := ExecutionHost{
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			defer func() { closed = true }()
			if err := emit(j.New("type", "node:token", "id", "action", "text", "starting")); err != nil {
				return "", err
			}
			dispatched++
			call.Set("dispatched", true)
			return "accepted", nil
		},
		Emit: func(event *Object) error {
			if event.Get("type") == "node:token" {
				if dispatched != 0 {
					t.Fatal("action dispatched before canonical header publication")
				}
				return stopped
			}
			return nil
		},
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); !errors.Is(err, stopped) || !closed || dispatched != 0 {
		t.Fatalf("unpublished action escaped: error=%v closed=%v dispatches=%d", err, closed, dispatched)
	}
	host.Emit = func(event *Object) error { return nil }
	if err := RunExecution(t.Context(), t.Context(), input.Copy().Merge(j.New("interrupted", []any{"action"})), host); err != nil || dispatched != 1 {
		t.Fatalf("undispatched action could not resume: %v; dispatches=%d", err, dispatched)
	}
}

func TestExecutionHostRetainsAcceptedOutputUntilCompletionPublication(t *testing.T) {
	input := j.New("steps", []any{hostTestStep()}, "runId", "completion", "cwd", t.TempDir())
	stopped := errors.New("consumer stopped at completion")
	dispatched, acknowledged := 0, 0
	host := ExecutionHost{
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			dispatched++
			call.Set("dispatched", true)
			return "confirmed output", nil
		},
		Emit: func(event *Object) error {
			if event.Get("type") == "node:complete" {
				return stopped
			}
			return nil
		},
		Acknowledge: func(control string) { acknowledged++ },
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); !errors.Is(err, stopped) || acknowledged != 0 {
		t.Fatalf("unpublished completion retired its result: %v; acknowledgements=%d", err, acknowledged)
	}
	var output string
	host.Emit = func(event *Object) error {
		if event.Get("type") == "node:complete" {
			output = text(event.Get("output"))
		}
		return nil
	}
	if err := RunExecution(t.Context(), t.Context(), input.Copy().Merge(j.New("interrupted", []any{"action"})), host); err != nil {
		t.Fatal(err)
	}
	if output != "confirmed output" || dispatched != 1 || acknowledged != 1 {
		t.Fatalf("confirmed action was lost/repeated: output=%q dispatches=%d acknowledgements=%d", output, dispatched, acknowledged)
	}
}

func TestExecutionHostPreservesAnUncertainActionOnInterruptedResume(t *testing.T) {
	cwd := t.TempDir()
	input := j.New("steps", []any{hostTestStep()}, "runId", "uncertain-result", "cwd", cwd)
	stopped := errors.New("canonical consumer stopped before the action returned")
	dispatched, closed := 0, false
	host := ExecutionHost{
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			defer func() { closed = true }()
			dispatched++
			call.Set("dispatched", true)
			return "", emit(j.New("type", "node:token", "id", "action", "text", "accepted"))
		},
		Emit: func(event *Object) error {
			if event.Get("type") == "node:token" {
				return stopped
			}
			return nil
		},
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); !errors.Is(err, stopped) || !closed || dispatched != 1 {
		t.Fatal("uncertain dispatch boundary was not exercised", err, closed, dispatched)
	}
	var failure string
	host.Emit = func(event *Object) error {
		if event.Get("type") == "node:error" {
			failure = text(event.Get("error"))
		}
		return nil
	}
	if err := RunExecution(t.Context(), t.Context(), input.Copy().Merge(j.New("interrupted", []any{"action"})), host); err != nil || dispatched != 1 || !strings.Contains(failure, "not repeated") {
		t.Fatal("uncertain action was repeated or hidden", err, dispatched, failure)
	}
	checkpoint, err := os.ReadFile(executionCheckpointPath(cwd, "uncertain-result", "action", ""))
	if err != nil || !strings.Contains(string(checkpoint), "call:0:run") {
		t.Fatal("uncertain intent was lost", err, string(checkpoint))
	}
}

func TestExecutionHostPreservesEquivalentUntilIterationLimits(t *testing.T) {
	for _, limit := range []struct {
		value any
		calls int
	}{{"2", 2}, {2.5, 3}} {
		t.Run(j.String(limit.value), func(t *testing.T) {
			until := j.New("id", "repeat", "label", "Repeat", "type", "until", "config", j.New("maxIterations", limit.value, "stopStepId", "action", "stopPath", "stop"), "body", []any{hostTestStep()})
			calls, output := 0, ""
			err := RunExecution(t.Context(), t.Context(), j.New("steps", []any{until}), ExecutionHost{
				Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
					calls++
					call.Set("dispatched", true)
					return `{"stop":false}`, nil
				},
				Emit: func(event *Object) error {
					if event.Get("type") == "node:complete" && event.Get("id") == "repeat" {
						output = text(event.Get("output"))
					}
					return nil
				},
			})
			if err != nil || calls != limit.calls || output != "Not approved after "+j.String(limit.value)+" iterations — skipping" {
				t.Fatal("until iteration normalization changed", err, calls, output)
			}
		})
	}
}

func TestExecutionHostCancellationSettlesAcceptedOutputBeforeTerminalEvent(t *testing.T) {
	cwd := t.TempDir()
	input := j.New("steps", []any{hostTestStep()}, "runId", "cancel-result", "cwd", cwd)
	parent, cancel := context.WithCancel(t.Context())
	defer cancel()
	dispatched := 0
	var terminal string
	host := ExecutionHost{
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			dispatched++
			call.Set("dispatched", true)
			cancel()
			return "saved during cancellation", nil
		},
		Emit: func(event *Object) error {
			terminal = text(event.Get("type"))
			if terminal == "cancelled" {
				value, err := runStateRequest(j.New("op", "read", "required", true, "path", executionCheckpointPath(cwd, "cancel-result", "action", "")))
				if err != nil || object(value).Get("call:0") != "saved during cancellation" {
					t.Fatalf("cancellation announced before output settlement: %v; %s", err, j.Encode(value))
				}
			}
			return nil
		},
	}
	if err := RunExecution(t.Context(), parent, input, host); err != nil || terminal != "cancelled" {
		t.Fatalf("cancellation failed: %v; terminal=%q", err, terminal)
	}
	var output string
	host.Emit = func(event *Object) error {
		if event.Get("type") == "node:complete" {
			output = text(event.Get("output"))
		}
		return nil
	}
	if err := RunExecution(t.Context(), t.Context(), input.Copy().Merge(j.New("interrupted", []any{"action"})), host); err != nil || output != "saved during cancellation" || dispatched != 1 {
		t.Fatalf("cancelled accepted action was lost/repeated: %v; output=%q dispatches=%d", err, output, dispatched)
	}
}

func TestExecutionHostParallelFailureDrainsAdmittedWork(t *testing.T) {
	loop := j.New("id", "each", "label", "Each", "type", "loop", "config", j.New("stepId", "source", "parseAs", "lines", "concurrency", 2), "body", []any{hostTestStep()})
	firstStarted, failed := make(chan struct{}), make(chan struct{})
	var mu sync.Mutex
	started, failures := []string{}, []string{}
	err := RunExecution(t.Context(), t.Context(), j.New("steps", []any{loop}, "outputs", j.New("source", "a\nb\nc\nd")), ExecutionHost{
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			path := text(call.Get("path"))
			mu.Lock()
			started = append(started, path)
			mu.Unlock()
			call.Set("dispatched", true)
			if path == "each[1]" {
				<-firstStarted
				return "", errors.New("failed")
			}
			close(firstStarted)
			<-failed
			if err := emit(j.New("type", "node:token", "id", "action", "text", "accepted result")); err != nil {
				return "", err
			}
			return "output", nil
		},
		Emit: func(event *Object) error {
			if event.Get("type") == "node:error" {
				failures = append(failures, text(event.Get("error")))
				if event.Get("loopPath") == "each[1]" {
					close(failed)
				}
			}
			return nil
		},
	})
	slices.Sort(started)
	if err != nil || !slices.Equal(started, []string{"each[0]", "each[1]"}) || !slices.Equal(failures, []string{"failed", "Child step failed"}) {
		t.Fatalf("parallel work not drained correctly: %v; started=%v errors=%v", err, started, failures)
	}
}

func TestExecutionHostCompositeTimeoutsAndCompletedWatchers(t *testing.T) {
	for _, seconds := range []int{0, 1, 10} {
		t.Run(j.String(seconds), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				loop := j.New("id", "each", "label", "Each", "type", "loop", "timeout", seconds, "config", j.New("stepId", "source", "parseAs", "lines"), "body", []any{hostTestStep()})
				failures := []string{}
				err := RunExecution(t.Context(), t.Context(), j.New("steps", []any{loop}, "outputs", j.New("source", "a\nb")), ExecutionHost{
					Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
						call.Set("dispatched", true)
						time.Sleep(time.Second)
						if control.Context.Err() != nil {
							return "", context.Cause(control.Context)
						}
						return "accepted", nil
					},
					Emit: func(event *Object) error {
						if event.Get("type") == "node:error" {
							failures = append(failures, text(event.Get("id"))+":"+text(event.Get("error")))
						}
						return nil
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				if seconds == 1 {
					if !slices.Equal(failures, []string{"each:Step timed out after 1s"}) {
						t.Fatalf("timeout was lost or inherited as a duplicate: %v", failures)
					}
				} else if len(failures) != 0 {
					t.Fatalf("completed composite timed out: %v", failures)
				}
			})
		})
	}
}

func TestExecutionCursorParentTimeoutDoesNotBecomeAChildFailure(t *testing.T) {
	loop := j.New("id", "each", "label", "Each", "type", "loop", "timeout", 1,
		"config", j.New("stepId", "source", "parseAs", "lines"), "body", []any{hostTestStep()})
	state, err := startExecution(j.New("steps", []any{loop}, "outputs", j.New("source", "a")))
	if err != nil {
		t.Fatal(err)
	}
	advance := func(input *Object) *Object {
		t.Helper()
		reply, err := nextExecution(state, input, false)
		if err != nil {
			t.Fatal(err)
		}
		state = object(reply.Get("state"))
		return object(reply.Get("command"))
	}
	parent := ""
	var call *Object
	for range 20 {
		command := advance(j.New())
		if command.Get("kind") == "enter" && object(command.Get("step")).Get("id") == "each" {
			parent = text(command.Get("id"))
		}
		if command.Get("kind") == "call" {
			call = command
			break
		}
	}
	if parent == "" || call == nil {
		t.Fatal("fixture did not reach its admitted child")
	}
	// Force the child reply ahead of the parent's timeout watcher. Both share
	// the same cancellation cause; only the parent owns this timeout error.
	command := advance(j.New("id", call.Get("id"), "error", "Step timed out after 1s", "cancelled", true))
	if command.Get("kind") != "leave" || command.Get("id") != call.Get("control") {
		t.Fatal("inherited timeout was emitted as a child failure", string(j.Encode(command)))
	}
	command = advance(j.New("controlError", parent, "error", "Step timed out after 1s"))
	if !j.DeepEqual(command.Get("event"), j.New("type", "node:error", "id", "each", "label", "Each", "error", "Step timed out after 1s")) {
		t.Fatal("parent lost its original timeout", string(j.Encode(command)))
	}
}

func TestExecutionHostRepairsAcceptedCheckpointAfterRunCancellation(t *testing.T) {
	cwd := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		parent, cancel := context.WithCancel(t.Context())
		defer cancel()
		path := executionCheckpointPath(cwd, "repair", "action", "")
		dispatched := 0
		repaired := make(chan struct{})
		err := RunExecution(t.Context(), parent, j.New("steps", []any{hostTestStep()}, "runId", "repair", "cwd", cwd), ExecutionHost{
			Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
				dispatched++
				call.Set("dispatched", true)
				// Keep the checkpoint namespace intact but make this publication
				// temporarily unavailable after the external result is accepted.
				if err := os.Mkdir(path+".blocked", 0700); err != nil {
					return "", err
				}
				if err := os.Rename(path, filepath.Join(path+".blocked", "retained")); err != nil {
					return "", err
				}
				if err := os.Rename(path+".blocked", path); err != nil {
					return "", err
				}
				cancel()
				go func() {
					time.Sleep(time.Second)
					if err := os.Rename(path, path+".blocked"); err != nil {
						t.Error(err)
					}
					if err := os.Rename(filepath.Join(path+".blocked", "retained"), path); err != nil {
						t.Error(err)
					}
					close(repaired)
				}()
				return "accepted once", nil
			},
			Emit: func(event *Object) error {
				if event.Get("type") == "cancelled" {
					value, err := runStateRequest(j.New("op", "read", "path", path, "required", true))
					if err != nil || object(value).Get("call:0") != "accepted once" {
						t.Fatalf("pending output was not recovered: %v; %s", err, j.Encode(value))
					}
				}
				return nil
			},
		})
		<-repaired
		if err != nil || dispatched != 1 {
			t.Fatalf("publication recovery repeated or lost work: %v; dispatches=%d", err, dispatched)
		}
	})
}

func TestExecutionHostCompositeTimeoutRetainsLateAcceptedChildOutput(t *testing.T) {
	cwd := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		loop := j.New("id", "each", "label", "Each", "type", "loop", "timeout", 1,
			"config", j.New("stepId", "source", "parseAs", "lines"), "body", []any{hostTestStep()})
		returned := false
		checkpointed := make(chan struct{})
		acknowledged := make(chan struct{}, 8)
		err := RunExecution(t.Context(), t.Context(), j.New("steps", []any{loop}, "outputs", j.New("source", "a"), "runId", "late-result", "cwd", cwd), ExecutionHost{
			Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
				call.Set("dispatched", true)
				// Cancellation does not undo an already accepted external effect.
				time.Sleep(2 * time.Second)
				returned = true
				return "accepted despite timeout", nil
			},
			Checkpointed: func(call *Object, failure error) {
				value, err := runStateRequest(j.New("op", "read", "path", executionCheckpointPath(cwd, "late-result", "action", "each[0]"), "required", true))
				if failure != nil || err != nil || object(value).Get("call:0") != "accepted despite timeout" {
					t.Errorf("receipt boundary preceded its accepted checkpoint: %v %v %s", failure, err, j.Encode(value))
				}
				close(checkpointed)
			},
			Acknowledge: func(control string) { <-checkpointed; acknowledged <- struct{}{} },
			Emit: func(event *Object) error {
				if event.Get("type") == "done" {
					if !returned {
						t.Fatal("execution finished while an accepted child was still running")
					}
					value, err := runStateRequest(j.New("op", "read", "path", executionCheckpointPath(cwd, "late-result", "action", "each[0]"), "required", true))
					if err != nil || object(value).Get("call:0") != "accepted despite timeout" {
						t.Fatalf("composite timeout discarded a real child outcome: %v; %s", err, j.Encode(value))
					}
				}
				return nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(acknowledged) == 0 {
			t.Fatal("late receipt retirement was never observed")
		}
	})
}

func TestExecutionHostContinuationPreservesLoopSourceAndBranch(t *testing.T) {
	condition := j.New("id", "choose", "label", "Choose", "type", "condition", "config", j.New("question", "yes?"), "yes", []any{hostTestStep()})
	loop := j.New("id", "each", "label", "Each", "type", "loop", "config", j.New("itemsFrom", "source.txt", "parseAs", "lines"), "body", []any{condition})
	input := j.New("steps", []any{loop}, "runId", "continuation", "cwd", t.TempDir())
	sourceReads, decisions, effects := 0, 0, 0
	var retained *Object
	stop := errors.New("Core lost during completion publication")
	host := ExecutionHost{
		Observe: func(progress *Object) error { retained = cloneObject(progress); return nil },
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			call.Set("dispatched", true)
			switch call.Get("operation") {
			case "loop-source":
				sourceReads++
				return "a\nb", nil
			case "condition":
				decisions++
				return "yes", nil
			default:
				effects++
				return "accepted", nil
			}
		},
		Emit: func(event *Object) error {
			if event.Get("type") == "node:complete" && event.Get("id") == "action" {
				return stop
			}
			return nil
		},
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); !errors.Is(err, stop) {
		t.Fatal(err)
	}
	if sourceReads != 1 || decisions != 1 || effects != 1 || retained.Get("emission") == nil {
		t.Fatalf("missing retained publication: source=%d decisions=%d effects=%d %s", sourceReads, decisions, effects, j.Encode(retained))
	}
	host.Resume = retained
	completed := []string{}
	host.Emit = func(event *Object) error {
		if event.Get("type") == "node:complete" && event.Get("id") == "action" {
			completed = append(completed, text(event.Get("loopPath")))
		}
		return nil
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); err != nil {
		t.Fatal(err)
	}
	if sourceReads != 1 || decisions != 2 || effects != 2 || !slices.Equal(completed, []string{"each[0]", "each[1]"}) {
		t.Fatalf("continuation reread source/repeated branch or lost publication: source=%d decisions=%d effects=%d completed=%v", sourceReads, decisions, effects, completed)
	}
	host.Resume = retained
	if err := RunExecution(t.Context(), t.Context(), input, host); err != nil || sourceReads != 1 || decisions != 2 || effects != 2 || len(completed) != 2 {
		t.Fatalf("finished continuation ran again: %v", err)
	}
}

func TestExecutionHostContinuationSettlesCallAfterItsFrameRetires(t *testing.T) {
	cwd := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		loop := j.New("id", "each", "label", "Each", "type", "loop", "timeout", 1,
			"config", j.New("stepId", "source", "parseAs", "lines"), "body", []any{hostTestStep()})
		input := j.New("steps", []any{loop}, "outputs", j.New("source", "a"), "runId", "retired-call", "cwd", cwd)
		var retained *Object
		host := ExecutionHost{
			Observe: func(progress *Object) error {
				if object(progress.Get("command")).Get("kind") == "done" && len(object(progress.Get("calls")).Keys()) != 0 {
					retained = cloneObject(progress)
				}
				return nil
			},
			Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
				call.Set("dispatched", true)
				time.Sleep(2 * time.Second)
				return "retained late result", nil
			},
			Emit: func(*Object) error { return nil },
		}
		if err := RunExecution(t.Context(), t.Context(), input, host); err != nil || retained == nil {
			t.Fatalf("no active-call continuation after timeout: %v %v", err, retained)
		}
		// A retained physical receipt reattaches the accepted result. The restored
		// parent timeout must already apply, without granting another dispatch.
		host.Resume = retained
		reattached := 0
		host.Execute = func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			reattached++
			var timeout *StepTimeoutError
			if !errors.As(context.Cause(control.Context), &timeout) {
				t.Error("restored child lost its retired parent's timeout")
			}
			call.Set("dispatched", true)
			return "retained late result", nil
		}
		if err := RunExecution(t.Context(), t.Context(), input, host); err != nil || reattached != 1 {
			t.Fatalf("late call did not reattach: %v; calls=%d", err, reattached)
		}
		value, err := runStateRequest(j.New("op", "read", "path", executionCheckpointPath(cwd, "retired-call", "action", "each[0]"), "required", true))
		if err != nil || object(value).Get("call:0") != "retained late result" {
			t.Fatalf("restored call lost its original checkpoint: %v; %s", err, j.Encode(value))
		}
	})
}

func TestExecutionHostContinuationRetriesReceiptRetirementAfterLeave(t *testing.T) {
	input := j.New("steps", []any{hostTestStep()}, "runId", "pending-ack", "cwd", t.TempDir())
	var retained *Object
	release := make(chan struct{})
	effects, acknowledgements := 0, 0
	host := ExecutionHost{
		Execute: func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error) {
			effects++
			call.Set("dispatched", true)
			return "accepted", nil
		},
		Emit: func(*Object) error { return nil },
		Acknowledge: func(string) {
			<-release
			acknowledgements++
		},
		Observe: func(progress *Object) error {
			control := object(object(progress.Get("controls")).Get("0:0"))
			if retained == nil && control.Get("retired") == true && control.Get("acknowledged") != true {
				retained = cloneObject(progress)
				close(release)
			}
			return nil
		},
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); err != nil || retained == nil || acknowledgements != 1 {
		t.Fatalf("retired control disappeared before its receipt ACK: %v; state=%v acknowledgements=%d", err, retained, acknowledgements)
	}
	host.Resume = retained
	host.Observe = nil
	if err := RunExecution(t.Context(), t.Context(), input, host); err != nil || effects != 1 || acknowledgements != 2 {
		t.Fatalf("retained ACK did not recover without dispatch: %v effects=%d acknowledgements=%d", err, effects, acknowledgements)
	}
}

func TestExecutionHostKeepsTheFailedJSONInputUntilItsDiagnosticReturns(t *testing.T) {
	loop := j.New("id", "each", "label", "Each", "type", "loop", "config", j.New("stepId", "source", "parseAs", "json-array"), "body", []any{hostTestStep()})
	input := j.New("steps", []any{loop}, "outputs", j.New("source", "{invalid"))
	stopped := errors.New("diagnostic transport unavailable")
	var retained *Object
	diagnostics := 0
	host := ExecutionHost{
		Observe: func(progress *Object) error { retained = cloneObject(progress); return nil },
		SyntaxError: func(raw string) (string, error) {
			diagnostics++
			if raw != "{invalid" {
				t.Error("diagnostic reread a different input", raw)
			}
			return "", stopped
		},
		Execute: func(*Object, *Object, *ExecutionControl, func(*Object) error) (string, error) {
			t.Error("invalid JSON admitted a child")
			return "", nil
		},
		Emit: func(*Object) error { return nil },
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); !errors.Is(err, stopped) || object(retained.Get("command")).Get("syntax") != "{invalid" {
		t.Fatal("failed diagnostic lost its immutable source", err, retained)
	}
	host.Resume = retained
	host.SyntaxError = func(raw string) (string, error) { diagnostics++; return "Original host JSON diagnostic", nil }
	failures := []string{}
	host.Emit = func(event *Object) error {
		if event.Get("type") == "node:error" {
			failures = append(failures, text(event.Get("error")))
		}
		return nil
	}
	if err := RunExecution(t.Context(), t.Context(), input, host); err != nil || diagnostics != 2 || !slices.Equal(failures, []string{"Original host JSON diagnostic"}) {
		t.Fatal("JSON diagnostic became a run exception or lost its input", err, diagnostics, failures)
	}
}
