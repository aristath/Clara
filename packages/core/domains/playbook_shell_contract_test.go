package domains

import (
	"net/http"
	"strings"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookShellKeepsDataPathsEnvironmentAndTerminalErrors(t *testing.T) {
	for _, row := range []struct {
		name, command, want, outputType, failure string
		seed                                     bool
	}{
		{name: "JSON recovery", command: `printf '%s' '{a: 1,}'`, want: `{"a":1}`, outputType: "json"},
		{name: "substituted path-like data", command: `printf '%s' '{{data.output}}'`, want: "@/literal-data", seed: true},
		{name: "shared data directory", command: `printf '%s' "$CLARA_DATA_DIR"`, want: "ROOT"},
		{name: "created workspace", command: `printf '%s|%s' "$PWD" "$(test -d .work && printf yes)"`, want: "CWD|yes"},
		{name: "working-directory shorthands", command: `printf '%s' "PLAYBOOK_CWD/latest.json|Playbook_CWD()/state.json|Playbook_CWD('other-playbook')/data.json|@/identity/SOUL.md"`, want: "CWD/latest.json|CWD/state.json|ROOT/playbooks/artifacts/other-playbook/data.json|ROOT/identity/SOUL.md"},
		{name: "substituted named workspace", command: `printf '%s' "Playbook_CWD('{{data.output}}')/data.json"`, want: "ROOT/playbooks/artifacts/other-playbook/data.json", seed: true},
		{name: "nonzero exit", command: `printf 'before\n'; printf 'bad\n' >&2; exit 7`, failure: "Shell command exited with code 7"},
		{name: "signal termination", command: `kill -TERM $$`, failure: "Shell command ended without an exit code"},
	} {
		t.Run(row.name, func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Shell contract invoked inference") })
			h := f.pump.x.handler
			nativePlaybookProcessTransport(t, h, nil)
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			step := j.New("id", "work", "type", "shell", "config", j.New("command", row.command))
			if row.outputType != "" {
				objectValue(step.Get("config")).Set("outputType", row.outputType)
			}
			steps := []any{}
			if row.seed {
				command := `printf '%s' '@''/literal-data'`
				if row.name == "substituted named workspace" {
					command = `printf '%s' 'other-playbook'`
				}
				steps = append(steps, j.New("id", "data", "type", "shell", "config", j.New("command", command)))
			}
			steps = append(steps, step, j.New("id", "after", "type", "shell", "config", j.New("command", "printf after")))
			target := j.New("id", "shell-contract", "cwd", dir, "steps", steps)
			actions, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
			if err != nil {
				t.Fatal(err)
			}
			completed, failure, tokens := "", "", ""
			workComplete, afterStarted := false, false
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", steps, "cwd", dir, "runId", "shell-contract"), playbooks.ExecutionHost{
				Execute: actions.execute, Checkpointed: actions.checkpointed, Acknowledge: actions.acknowledge,
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:start" && event.Get("id") == "after" {
						afterStarted = true
					}
					if event.Get("id") != "work" {
						return nil
					}
					switch event.Get("type") {
					case "node:complete":
						completed = stringValue(event.Get("output"))
						workComplete = true
					case "node:error":
						failure = stringValue(event.Get("error"))
					case "node:token":
						tokens += stringValue(event.Get("text"))
					}
					return nil
				},
			})
			want := strings.NewReplacer("CWD", dir, "ROOT", h.root).Replace(row.want)
			if err != nil || failure != row.failure || row.failure == "" && (!workComplete || completed != want || !afterStarted) || row.failure != "" && (workComplete || afterStarted) {
				t.Fatal("Shell boundary changed", err, completed, want, failure, workComplete, afterStarted)
			}
			if row.name == "nonzero exit" && !strings.Contains(tokens, "[exit 7]") {
				t.Fatal("Failed shell lost its diagnostic output", tokens)
			}
		})
	}
}
