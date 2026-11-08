package domains

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Retain the old engine's exact canonical-consumer interruption boundaries.
// Browser observation is deliberately not used as publication acknowledgement.
func TestNativePlaybookResumeRetainsHelperOutputAfterWorkspaceCleanup(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("resume dispatched inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	for name, source := range map[string]string{
		"playbook.js": `const fs=require("node:fs"),path=require("node:path");
const dir=path.join(playbook.cwd,playbook.runId);
fs.mkdirSync(dir,{recursive:true});
await run("result.mjs",{cwd:dir,env:{COUNTER:path.join(playbook.cwd,"counter")}});
fs.rmSync(dir,{recursive:true,force:true});`,
		"result.mjs": `import {appendFileSync,writeFileSync} from "node:fs";
appendFileSync(process.env.COUNTER,"x");
writeFileSync("result.json",'{"images":["seed"]}');
console.log('{"images":["seed"]}');`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	step := j.New("id", "orchestrator", "label", "Orchestrator", "type", "orchestrator", "config", j.New("file", "playbook.js"))
	target := j.New("id", "cleanup-resume", "name", "Cleanup resume", "cwd", dir, "playbookDir", dir, "steps", []any{step})
	name, err := h.playbookInterpret("checkpoint-name", "run", "orchestrator", "")
	if err != nil {
		t.Fatal(err)
	}
	checkpoint := filepath.Join(dir, ".work", stringValue(name))
	stopped := errors.New("canonical completion not acknowledged")
	for attempt := range 2 {
		f.pump.frame.Set("callId", fmt.Sprintf("resume-attempt-%d", attempt))
		a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
		if err != nil {
			t.Fatal(err)
		}
		completed := ""
		err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", []any{step}, "runId", "run", "cwd", dir), playbooks.ExecutionHost{
			Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
			Emit: func(event *j.Object) error {
				if event.Get("type") == "node:error" {
					t.Error("native helper failed", string(j.Encode(event)))
				}
				if event.Get("type") == "node:complete" {
					completed = stringValue(event.Get("output"))
					if attempt == 0 {
						return stopped
					}
				}
				return nil
			},
		})
		if attempt == 0 && !errors.Is(err, stopped) || attempt == 1 && err != nil || completed != "{\"images\":[\"seed\"]}\n" {
			t.Fatal("canonical replay changed the final helper output", err, completed)
		}
		counter, readErr := os.ReadFile(filepath.Join(dir, "counter"))
		_, workErr := os.Stat(filepath.Join(dir, "run"))
		_, checkpointErr := os.Stat(checkpoint)
		if readErr != nil || string(counter) != "x" || !os.IsNotExist(workErr) || attempt == 0 && checkpointErr != nil || attempt == 1 && !os.IsNotExist(checkpointErr) {
			t.Fatal("replay repeated the helper or lost its checkpoint/cleanup", attempt, readErr, string(counter), workErr, checkpointErr)
		}
	}
}
