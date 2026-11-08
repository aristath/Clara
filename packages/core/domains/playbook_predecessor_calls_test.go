package domains

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The original execution-predecessor test's event assertions live with the
// native cursor. This separately preserves its exact capability-call assertions
// through actual native preparation, substitution, model requests and shell
// execution. Providers use the predecessor's controlled reply function; expected
// calls are never regenerated from the replacement.
func TestNativePlaybookCapabilitiesMatchActualTSCallTraces(t *testing.T) {
	raw, err := os.ReadFile("../../playbook-runtime/testdata/execution-events-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	cases := values(objectValue(decoded).Get("cases"))
	if len(cases) != 23 {
		t.Fatal("actual TS capability trace coverage changed", len(cases))
	}
	for _, value := range cases {
		row := objectValue(value)
		scenario := objectValue(row.Get("scenario"))
		t.Run(stringValue(scenario.Get("name")), func(t *testing.T) {
			f := nativeScriptFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				content := ""
				for _, value := range values(input.Get("messages")) {
					message := objectValue(value)
					if message.Get("role") == "user" {
						content = stringValue(message.Get("content"))
					}
				}
				answer := "answer:" + content
				if content == "EMPTY" {
					answer = " "
				} else if strings.Contains(content, "APPROVE") {
					answer = "yes"
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("delta", j.New("content", answer))})))
			})
			h := f.pump.x.handler
			cwd := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			files := objectValue(scenario.Get("files"))
			for _, name := range files.Keys() {
				path := filepath.Join(cwd, name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(stringValue(files.Get(name))), 0600); err != nil {
					t.Fatal(err)
				}
			}
			target := j.New("id", "fixture", "name", "Fixture", "cwd", cwd, "playbookDir", cwd, "steps", scenario.Get("steps"))
			if scenario.Has("durable") {
				path := filepath.Join(cwd, "state.json")
				if err := os.WriteFile(path, j.Encode(scenario.Get("durable")), 0600); err != nil {
					t.Fatal(err)
				}
				target.Set("statePath", path)
			}
			prepared := j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true)
			a, err := f.pump.prepareActions(t.Context(), f.request, prepared)
			if err != nil {
				t.Fatal(err)
			}
			var mu sync.Mutex
			calls := []any{}
			headers := map[string]string{}
			magi := map[string]bool{}
			nativePlaybookProcessTransport(t, h, func(effect, result *j.Object) error {
				if effect.Get("kind") != "shell" {
					return nil
				}
				output, err := h.shellOutput(stringValue(result.Get("stdout")), stringValue(result.Get("stderr")), result.Get("exitCode"))
				if err != nil {
					return err
				}
				mu.Lock()
				defer mu.Unlock()
				calls = append(calls, j.New("kind", "shell", "step", j.New("command", effect.Get("command"), "cwd", effect.Get("cwd"), "timeout", contextNumber(effect.Get("timeoutMs"))/1000, "playbookCwd", cwd), "result", j.New("output", output, "exitCode", result.Get("exitCode"))))
				return nil
			})
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "domainObservations" {
					frame := objectValue(q.Get("pending"))
					id := stringValue(frame.Get("callId"))
					if frame.Get("stage") == "registered" && objectValue(frame.Get("toolInvocation")).Get("name") == "consult_magi" {
						mu.Lock()
						if !magi[id] {
							magi[id] = true
							calls = append(calls, j.New("kind", "magi", "content", objectValue(frame.Get("args")).Get("prompt")))
						}
						mu.Unlock()
					}
				}
				effect := objectValue(objectValue(q.Get("input")).Get("effect"))
				if action == "jobProvider" && q.Get("command") == "start" && effect.Get("kind") == "playbook-model-request" {
					params := objectValue(objectValue(effect.Get("request")).Get("params"))
					content := ""
					for _, value := range values(params.Get("messages")) {
						if message := objectValue(value); message.Get("role") == "user" {
							content = stringValue(message.Get("content"))
						}
					}
					jobID := stringValue(objectValue(objectValue(q.Get("input")).Get("job")).Get("id"))
					mu.Lock()
					stepID, longest := "", 0
					for parent, header := range headers {
						if strings.HasPrefix(jobID, parent) && len(parent) > longest {
							stepID, longest = header, len(parent)
						}
					}
					calls = append(calls, j.New("kind", "prompt", "id", stepID, "content", content))
					mu.Unlock()
				}
				return original(ctx, action, user, args)
			}
			resume := j.New()
			for _, value := range values(scenario.Get("resume")) {
				pair := values(value)
				resume.Set(stringValue(pair[0]), pair[1])
			}
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", scenario.Get("steps"), "outputs", scenario.Get("initial"), "resume", resume, "statePath", target.Get("statePath"), "cwd", cwd), playbooks.ExecutionHost{
				Execute: func(call, step *j.Object, control *playbooks.ExecutionControl, emit func(*j.Object) error) (string, error) {
					return a.execute(call, step, control, func(event *j.Object) error {
						if event.Get("type") == "node:token" && strings.Contains(stringValue(event.Get("text")), "[PROMPT]") {
							a.mu.Lock()
							entry := a.calls[call.Get("id")]
							a.mu.Unlock()
							mu.Lock()
							headers[stringValue(entry.frame.Get("callId"))] = stringValue(event.Get("id"))
							mu.Unlock()
						}
						return emit(event)
					})
				},
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:error" {
						t.Logf("native step failure: %s", j.Encode(event))
					}
					return nil
				}, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
			})
			if err != nil {
				t.Fatal(err)
			}
			actual, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(calls)), cwd, "WORK")))
			if err != nil {
				t.Fatal(err)
			}
			expected := j.Clone(row.Get("calls"))
			if scenario.Get("parallel") == true {
				byContent := func(rows []any) {
					sort.SliceStable(rows, func(i, k int) bool {
						return stringValue(objectValue(rows[i]).Get("content")) < stringValue(objectValue(rows[k]).Get("content"))
					})
				}
				byContent(values(actual))
				byContent(values(expected))
			}
			if !j.DeepEqual(actual, expected) {
				t.Fatalf("TS capability calls changed\nactual=%s\nexpected=%s", j.Encode(actual), j.Encode(expected))
			}
		})
	}
}
