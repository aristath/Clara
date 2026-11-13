package domains

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookNestedFileLoopResumesOnlyItsActiveInnerItem(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Deterministic loop invoked inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	state, seen := filepath.Join(dir, "state.json"), filepath.Join(dir, "seen.txt")
	shell := func(id, command string) *j.Object {
		return j.New("id", id, "type", "shell", "config", j.New("command", command))
	}
	record := shell("record", `printf '%s:%s\n' '{{outer.item}}' '{{item}}' >> seen.txt; [ '{{item}}' != q2 ]`)
	outerWrite := shell("write-outer", `printf '["A"]' > outer.json; : > seen.txt`)
	innerWrite := shell("write-inner", `printf 'write-inner\n' >> seen.txt; printf 'q1\nq2\n' > queries.txt`)
	inner := j.New("id", "inner", "type", "loop", "config", j.New("itemsFrom", filepath.Join(dir, "queries.txt"), "parseAs", "lines"), "body", []any{record})
	steps := []any{outerWrite, j.New("id", "outer", "type", "loop", "config", j.New("itemsFrom", filepath.Join(dir, "outer.json"), "parseAs", "json-array"), "body", []any{innerWrite, inner})}
	for attempt := range 2 {
		f.pump.frame.Set("callId", fmt.Sprintf("nested-loop-%d", attempt))
		runID := "run"
		if attempt == 1 {
			runID = "resumed"
			if _, err := f.pump.record(playbookRecord("createPlaybookRun", j.New("id", runID, "playbookId", "nested-loop", "mode", "manual", "runAsUserId", "user-1"))); err != nil {
				t.Fatal(err)
			}
			f.pump.frame.Set("runId", runID)
			objectValue(outerWrite.Get("config")).Set("command", "exit 99")
			objectValue(innerWrite.Get("config")).Set("command", "exit 99")
			objectValue(record.Get("config")).Set("command", `printf '%s:%s\n' '{{outer.item}}' '{{item}}' >> seen.txt`)
		}
		target := j.New("id", "nested-loop", "name", "Nested loop", "cwd", dir, "statePath", state, "steps", steps)
		actions, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
		if err != nil {
			t.Fatal(err)
		}
		var failures []string
		completed := false
		err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", steps, "cwd", dir, "statePath", state, "runId", runID), playbooks.ExecutionHost{
			Execute: actions.execute, Checkpointed: actions.checkpointed, Acknowledge: actions.acknowledge,
			Emit: func(event *j.Object) error {
				if event.Get("type") == "node:error" {
					failures = append(failures, stringValue(event.Get("id"))+":"+stringValue(event.Get("loopPath")))
				}
				if event.Get("type") == "node:complete" && event.Get("id") == "record" && event.Get("loopPath") == "outer[0]/inner[1]" {
					completed = true
				}
				return nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(seen)
		if err != nil {
			t.Fatal(err)
		}
		checkpoint, readErr := os.ReadFile(state)
		if attempt == 0 {
			value, parseErr := j.Decode(checkpoint)
			if string(data) != "write-inner\nA:q1\nA:q2\n" || len(failures) == 0 || failures[0] != "record:outer[0]/inner[1]" || readErr != nil || parseErr != nil || !j.DeepEqual(value, j.New("write-outer", "done", "outer", "A", "outer[0]/inner", "q2", "outer[0]/inner[1]/record", "q2")) {
				t.Fatal("Nested failure lost scoped recovery state", string(data), failures, string(checkpoint), readErr, parseErr)
			}
		} else if string(data) != "write-inner\nA:q1\nA:q2\nA:q2\n" || len(failures) != 0 || !completed || !os.IsNotExist(readErr) {
			t.Fatal("Resume repeated a completed outer action or lost the active item", string(data), failures, completed, readErr)
		}
	}
}

func TestNativePlaybookActiveLoopChildRewindsOnlyForRequiredOutput(t *testing.T) {
	for _, needsOutput := range []bool{false, true} {
		t.Run(fmt.Sprint(needsOutput), func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Deterministic resume invoked inference") })
			h := f.pump.x.handler
			nativePlaybookProcessTransport(t, h, nil)
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			state := filepath.Join(dir, "state.json")
			for name, content := range map[string]string{"state.json": `{"write-items":"done","each":"B","each[1]/second":"B"}`, "items.json": `["A","B"]`, "seen.txt": ""} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			firstCommand, secondCommand, want := `printf 'first:%s\n' '{{item}}' >> seen.txt`, `printf 'second:%s\n' '{{item}}' >> seen.txt`, "second:B\n"
			if needsOutput {
				firstCommand = `printf 'first:%s' '{{item}}'`
				secondCommand = `printf '%s -> %s\n' '{{first.output}}' '{{item}}' >> seen.txt`
				want = "first:B -> B\n"
			}
			shell := func(id, command string) any {
				return j.New("id", id, "type", "shell", "config", j.New("command", command))
			}
			steps := []any{shell("write-items", "exit 99"), j.New("id", "each", "type", "loop", "config", j.New("itemsFrom", filepath.Join(dir, "items.json"), "parseAs", "json-array"), "body", []any{shell("first", firstCommand), shell("second", secondCommand)})}
			target := j.New("id", "active-child", "cwd", dir, "statePath", state, "steps", steps)
			actions, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
			if err != nil {
				t.Fatal(err)
			}
			starts := []string{}
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", steps, "cwd", dir, "statePath", state, "runId", "active-child"), playbooks.ExecutionHost{
				Execute: actions.execute, Checkpointed: actions.checkpointed, Acknowledge: actions.acknowledge,
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:error" {
						t.Error("Active child failed", string(j.Encode(event)))
					}
					if event.Get("type") == "node:start" {
						starts = append(starts, stringValue(event.Get("id")))
					}
					return nil
				},
			})
			data, readErr := os.ReadFile(filepath.Join(dir, "seen.txt"))
			_, stateErr := os.Stat(state)
			_, sourceErr := os.Stat(filepath.Join(dir, "items.json"))
			firstStarted := false
			for _, id := range starts {
				if id == "write-items" {
					t.Error("Resume repeated the completed source producer")
				}
				firstStarted = firstStarted || id == "first"
			}
			if err != nil || readErr != nil || string(data) != want || firstStarted != needsOutput || !os.IsNotExist(stateErr) || sourceErr != nil {
				t.Fatal("Resume lost its local dependency boundary", err, string(data), readErr, starts, stateErr, sourceErr)
			}
		})
	}
}

func TestNativePlaybookUntilStopsOnItsJSONResultAndFailuresStopDownstream(t *testing.T) {
	for _, kind := range []string{"until-json", "until-failure", "loop-failure"} {
		t.Run(kind, func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) {
				t.Error("Deterministic control flow invoked inference")
			})
			h := f.pump.x.handler
			nativePlaybookProcessTransport(t, h, nil)
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			shell := func(id, command string) *j.Object {
				return j.New("id", id, "type", "shell", "config", j.New("command", command))
			}
			bump := shell("bump", `n=$(cat count.txt 2>/dev/null || printf 0); n=$((n+1)); printf '%s' "$n" > count.txt; printf '{"attempt":%s}' "$n"`)
			validate := shell("validate", `n=$(cat count.txt); valid=false; if [ "$n" -ge 2 ]; then valid=true; fi; printf '{"valid":%s,"attempt":%s}' "$valid" "$n"`)
			objectValue(bump.Get("config")).Set("outputType", "json")
			objectValue(validate.Get("config")).Set("outputType", "json")
			block := j.New("id", "retry", "type", "until", "config", j.New("maxIterations", 5, "stopStepId", "validate", "stopPath", "valid", "stopEquals", true), "body", []any{bump, validate})
			after := shell("after", `printf '%s' '{{validate.attempt}}'`)
			if kind != "until-json" {
				objectValue(bump.Get("config")).Set("command", "exit 9")
				if kind == "loop-failure" {
					block = j.New("id", "each", "type", "loop", "config", j.New("stepId", "items", "parseAs", "lines"), "body", []any{bump})
				}
				objectValue(after.Get("config")).Set("command", "touch should-not-run")
			}
			steps := []any{block, after}
			target := j.New("id", "control-flow", "cwd", dir, "steps", steps)
			actions, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
			if err != nil {
				t.Fatal(err)
			}
			completions, failures := map[string]string{}, map[string]string{}
			failurePaths := map[string]string{}
			starts := []string{}
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", steps, "cwd", dir, "runId", "control-flow", "outputs", j.New("items", "one\ntwo")), playbooks.ExecutionHost{
				Execute: actions.execute, Checkpointed: actions.checkpointed, Acknowledge: actions.acknowledge,
				Emit: func(event *j.Object) error {
					id := stringValue(event.Get("id"))
					switch event.Get("type") {
					case "node:complete":
						completions[id] = stringValue(event.Get("output"))
					case "node:error":
						failures[id] = stringValue(event.Get("error"))
						failurePaths[id] = stringValue(event.Get("loopPath"))
					case "node:start":
						starts = append(starts, id)
					}
					return nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			if kind == "until-json" {
				count, readErr := os.ReadFile(filepath.Join(dir, "count.txt"))
				if readErr != nil || string(count) != "2" || completions["retry"] != "Approved" || completions["after"] != "2" || len(failures) != 0 {
					t.Fatal("Until ignored its actual JSON result", string(count), readErr, completions, failures)
				}
			} else {
				for _, id := range starts {
					if id == "after" {
						t.Error("Failed composite started downstream work")
					}
				}
				if _, err := os.Stat(filepath.Join(dir, "should-not-run")); !os.IsNotExist(err) {
					t.Fatal("Failed composite dispatched downstream work", err)
				}
				if failures["bump"] == "" || !strings.Contains(failures[stringValue(block.Get("id"))], "Child step failed") || completions[stringValue(block.Get("id"))] != "" {
					t.Fatal("Composite failure was lost or marked complete", completions, failures)
				}
				if failurePaths["bump"] != stringValue(block.Get("id"))+"[0]" {
					t.Fatal("Composite failure lost its iteration scope", failurePaths)
				}
			}
		})
	}
}

func TestNativePlaybookLoopReusesCanonicalCompletedOutputInItsSummary(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Cached loop invoked inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	loop := j.New("id", "each", "type", "loop", "config", j.New("stepId", "items", "parseAs", "lines"), "body", []any{j.New("id", "read", "type", "shell", "config", j.New("command", `printf '%s' '{{item}}'`))})
	target := j.New("id", "cached-loop", "cwd", dir, "steps", []any{loop})
	actions, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
	if err != nil {
		t.Fatal(err)
	}
	started := []string{}
	summary := ""
	err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", []any{loop}, "cwd", dir, "runId", "cached-loop", "outputs", j.New("items", "one\ntwo"), "resume", j.New("each[0]/read", "cached one")), playbooks.ExecutionHost{
		Execute: actions.execute, Checkpointed: actions.checkpointed, Acknowledge: actions.acknowledge,
		Emit: func(event *j.Object) error {
			if event.Get("type") == "node:error" {
				t.Error("Cached loop failed", string(j.Encode(event)))
			}
			if event.Get("type") == "node:start" && event.Get("id") == "read" {
				started = append(started, stringValue(event.Get("loopPath")))
			}
			if event.Get("type") == "node:complete" && event.Get("id") == "each" {
				summary = stringValue(event.Get("output"))
			}
			return nil
		},
	})
	if err != nil || len(started) != 1 || started[0] != "each[1]" || !strings.Contains(summary, "- 0: cached one") || !strings.Contains(summary, "- 1: two") {
		t.Fatal("Cached output was repeated or omitted from the loop summary", err, started, summary)
	}
}
