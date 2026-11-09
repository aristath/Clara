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
	for _, native := range []bool{false, true} {
		t.Run(fmt.Sprintf("native=%v", native), func(t *testing.T) { playbookResumeRetainsHelperOutput(t, native) })
	}
}

func playbookResumeRetainsHelperOutput(t *testing.T, native bool) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("resume dispatched inference") })
	h := f.pump.x.handler
	helperCalls := 0
	nativePlaybookProcessTransport(t, h, func(effect, result *j.Object) error {
		helperCalls++
		if native {
			request := objectValue(effect.Get("request"))
			args := values(request.Get("args"))
			executable, err := os.Executable()
			if err != nil {
				return err
			}
			if len(args) != 3 || args[0] != "--playbook-helper" || args[1] != "identity" || request.Get("file") != executable || request.Get("replaceEnv") != true {
				t.Error("bundled helper did not use the native utility", request)
			}
		}
		return nil
	})
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	files := map[string]string{
		"playbook.js": `const fs=require("node:fs"),path=require("node:path");
const dir=path.join(playbook.cwd,playbook.runId);
fs.mkdirSync(dir,{recursive:true});
await run("result.mjs",{cwd:dir,env:{COUNTER:path.join(playbook.cwd,"counter")}});
fs.rmSync(dir,{recursive:true,force:true});`,
		"result.mjs": `import {appendFileSync,writeFileSync} from "node:fs";
appendFileSync(process.env.COUNTER,"x");
writeFileSync("result.json",'{"images":["seed"]}');
console.log('{"images":["seed"]}');`,
	}
	expected := "{\"images\":[\"seed\"]}\n"
	if native {
		expected = "[{\"id\":\"seed\"}]\n"
		files["playbook.js"] = `const fs=require("node:fs"),path=require("node:path");
const dir=path.join(playbook.cwd,playbook.runId);
fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(dir,"available-images.json"),'[{"id":"seed","description":"Seed"}]');
fs.writeFileSync(path.join(dir,"selected-image-ids.json"),'["seed"]');
fs.writeFileSync(path.join(dir,"resolved-images.json"),'[{"id":"seed"}]');
await run("native:identity",{cwd:dir,env:{OPERATION:"save-result",COUNT:"1"}});
fs.rmSync(dir,{recursive:true,force:true});`
	}
	for name, source := range files {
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
		if attempt == 0 && !errors.Is(err, stopped) || attempt == 1 && err != nil || completed != expected {
			t.Fatal("canonical replay changed the final helper output", err, completed)
		}
		counter, readErr := os.ReadFile(filepath.Join(dir, "counter"))
		_, workErr := os.Stat(filepath.Join(dir, "run"))
		_, checkpointErr := os.Stat(checkpoint)
		if (!native && (readErr != nil || string(counter) != "x")) || helperCalls != 1 || !os.IsNotExist(workErr) || attempt == 0 && checkpointErr != nil || attempt == 1 && !os.IsNotExist(checkpointErr) {
			t.Fatal("replay repeated the helper or lost its checkpoint/cleanup", attempt, readErr, string(counter), workErr, checkpointErr)
		}
	}
}
