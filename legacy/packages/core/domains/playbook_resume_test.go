package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookResumeKeepsScopedScriptOutputsIndependent(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("resume dispatched inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	steps := []any{}
	for _, id := range []string{"first", "second"} {
		for extension, source := range map[string]string{"js": `await run("` + id + `.sh")`, "sh": "printf " + id + " >> counter; printf " + id} {
			if err := os.WriteFile(filepath.Join(dir, id+"."+extension), []byte(source), 0600); err != nil {
				t.Fatal(err)
			}
		}
		steps = append(steps, j.New("id", id, "type", "orchestrator", "label", id, "config", j.New("file", id+".js")))
	}
	target := j.New("id", "scoped-checkpoints", "name", "Scoped checkpoints", "cwd", dir, "playbookDir", dir, "steps", steps)
	stopped := errors.New("first completion not acknowledged")
	for attempt := range 2 {
		f.pump.frame.Set("callId", fmt.Sprintf("scoped-attempt-%d", attempt))
		a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
		if err != nil {
			t.Fatal(err)
		}
		input := j.New("steps", steps, "runId", "run", "cwd", dir)
		if attempt == 1 {
			input.Set("resume", j.New("first", "first"))
		}
		completed := []string{}
		err = playbooks.RunExecution(t.Context(), t.Context(), input, playbooks.ExecutionHost{
			Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
			Emit: func(event *j.Object) error {
				if event.Get("type") == "node:error" {
					t.Error("scoped script failed", string(j.Encode(event)))
				}
				if event.Get("type") == "node:complete" {
					completed = append(completed, stringValue(event.Get("output")))
					if attempt == 0 {
						return stopped
					}
				}
				return nil
			},
		})
		want := "first"
		if attempt == 1 {
			want = "second"
		}
		if attempt == 0 && !errors.Is(err, stopped) || attempt == 1 && err != nil || strings.Join(completed, ",") != want {
			t.Fatal("scoped resume changed completions", attempt, err, completed)
		}
	}
	count, err := os.ReadFile(filepath.Join(dir, "counter"))
	if err != nil || string(count) != "firstsecond" {
		t.Fatal("scoped resume repeated or confused helpers", err, string(count))
	}
}

func TestNativePlaybookResumePrefersCompletedOutputOverDurableMarker(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("resume dispatched inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	state := filepath.Join(dir, "state.json")
	if err := os.WriteFile(state, []byte(`{"fetch":"done"}`), 0600); err != nil {
		t.Fatal(err)
	}
	steps := []any{
		j.New("id", "fetch", "type", "shell", "config", j.New("command", "exit 99")),
		j.New("id", "read", "type", "shell", "config", j.New("command", `printf "%s" "{{fetch.output}} + resumed"`)),
	}
	target := j.New("id", "state-output-test", "name", "State output", "cwd", dir, "statePath", state, "steps", steps)
	a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
	if err != nil {
		t.Fatal(err)
	}
	output := ""
	err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", steps, "cwd", dir, "statePath", state, "resume", j.New("fetch", "cached result")), playbooks.ExecutionHost{
		Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
		Emit: func(event *j.Object) error {
			if event.Get("id") == "fetch" && event.Get("type") == "node:start" || event.Get("type") == "node:error" {
				t.Error("completed step was executed or failed", string(j.Encode(event)))
			}
			if event.Get("id") == "read" && event.Get("type") == "node:complete" {
				output = stringValue(event.Get("output"))
			}
			return nil
		},
	})
	_, stateErr := os.Stat(state)
	if err != nil || output != "cached result + resumed" || !os.IsNotExist(stateErr) {
		t.Fatal("durable marker replaced canonical output or survived completion", err, output, stateErr)
	}
}

func TestNativePlaybookResumeDoesNotTreatTheShellBannerAsDispatch(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("resume dispatched inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	step := j.New("id", "work", "label", "Work", "type", "shell", "config", j.New("command", "printf x >> counter; printf done"))
	target := j.New("id", "undispatched-shell", "name", "Undispatched shell", "cwd", dir, "steps", []any{step})
	stopped := errors.New("canonical shell banner not acknowledged")
	for attempt := range 2 {
		f.pump.frame.Set("callId", fmt.Sprintf("banner-attempt-%d", attempt))
		a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
		if err != nil {
			t.Fatal(err)
		}
		input := j.New("steps", []any{step}, "runId", "run", "cwd", dir)
		if attempt == 1 {
			input.Set("interrupted", []any{"work"})
		}
		output := ""
		err = playbooks.RunExecution(t.Context(), t.Context(), input, playbooks.ExecutionHost{
			Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
			Emit: func(event *j.Object) error {
				if attempt == 0 && event.Get("type") == "node:token" && strings.Contains(stringValue(event.Get("text")), "[SHELL]") {
					return stopped
				}
				if event.Get("type") == "node:error" {
					t.Error("undispatched shell failed to resume", string(j.Encode(event)))
				}
				if event.Get("type") == "node:complete" {
					output = stringValue(event.Get("output"))
				}
				return nil
			},
		})
		count, readErr := os.ReadFile(filepath.Join(dir, "counter"))
		if attempt == 0 && (!errors.Is(err, stopped) || !os.IsNotExist(readErr)) || attempt == 1 && (err != nil || readErr != nil || string(count) != "x" || output != "done") {
			t.Fatal("shell banner became an accepted effect", attempt, err, readErr, string(count), output)
		}
	}
}

func TestNativePlaybookInterruptedScriptDoesNotReplayWithoutCheckpoint(t *testing.T) {
	for _, test := range []struct{ name, state, failure string }{
		{"missing", "", "ENOENT"},
		{"damaged values", `{"accepted":null}`, "JSON object of string values"},
		{"damaged object", `[]`, "JSON object of string values"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
				t.Error("interrupted script dispatched inference")
			})
			h := f.pump.x.handler
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			name, err := h.playbookInterpret("checkpoint-name", "run", "work", "")
			if err != nil {
				t.Fatal(err)
			}
			checkpoint := filepath.Join(dir, ".work", stringValue(name))
			if test.state != "" {
				if err := os.MkdirAll(filepath.Dir(checkpoint), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(checkpoint, []byte(test.state), 0600); err != nil {
					t.Fatal(err)
				}
			}
			for name, source := range map[string]string{"playbook.js": `await run("effect.sh")`, "effect.sh": "touch effect"} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0600); err != nil {
					t.Fatal(err)
				}
			}
			step := j.New("id", "work", "type", "orchestrator", "config", j.New("file", "playbook.js"))
			target := j.New("id", "missing-checkpoint", "name", "Missing checkpoint", "cwd", dir, "playbookDir", dir, "steps", []any{step})
			a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true,
				"resume", j.New("outputs", j.New(), "interrupted", []any{"work"})))
			if err != nil {
				t.Fatal(err)
			}
			failure := ""
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			err = playbooks.RunExecution(ctx, ctx, j.New("steps", []any{step}, "runId", "run", "cwd", dir, "interrupted", []any{"work"}), playbooks.ExecutionHost{
				Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:error" {
						failure = stringValue(event.Get("error"))
					}
					return nil
				},
			})
			_, effectErr := os.Stat(filepath.Join(dir, "effect"))
			if err != nil || !strings.Contains(failure, test.failure) || !os.IsNotExist(effectErr) || ctx.Err() != nil {
				t.Fatal("missing checkpoint replayed effects or hid its failure", err, failure, effectErr)
			}
			retained, readErr := os.ReadFile(checkpoint)
			if test.state == "" && !os.IsNotExist(readErr) || test.state != "" && (readErr != nil || string(retained) != test.state) {
				t.Fatal("unavailable or damaged checkpoint became empty state", readErr, string(retained))
			}
		})
	}
}
