package domains

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Preparation is not permission to execute later. Revoke while the caller is
// handling the start event and verify the actual native effect remains absent.
func TestNativePlaybookRechecksRevokedPermissionsBeforeDispatch(t *testing.T) {
	for _, kind := range []string{"shell", "tool"} {
		t.Run(kind, func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("permission test invoked inference") })
			h := f.pump.x.handler
			dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
			name := "run_shell"
			step := j.New("id", "effect", "type", kind, "config", j.New("command", "printf x > effect"))
			if kind == "tool" {
				name = "read_file"
				step.Set("config", j.New("tool", name, "args", j.New("path", "PLAYBOOK_CWD/effect")))
			}
			a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", j.New("id", "permission", "cwd", dir, "steps", []any{step}), "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
			if err != nil {
				t.Fatal(err)
			}
			original := h.effect
			var dispatched atomic.Bool
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				if action == "jobProvider" && objectValue(args).Get("command") == "start" || action == "domainObservations" && objectValue(objectValue(args).Get("pending")).Get("stage") == "registered" {
					dispatched.Store(true)
				}
				return original(ctx, action, user, args)
			}
			revoked, failure := false, ""
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", []any{step}), playbooks.ExecutionHost{
				Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:token" && !revoked {
						a.settings.Set("toolPermissions", j.New("profiles", j.New("playbooks", j.New("default", "allow", "tools", j.New(name, "deny")))))
						revoked = true
					}
					if event.Get("type") == "node:error" {
						failure = stringValue(event.Get("error"))
					}
					return nil
				},
			})
			_, statErr := os.Stat(filepath.Join(dir, "effect"))
			if err != nil || !revoked || !strings.Contains(failure, "denied") || dispatched.Load() || !os.IsNotExist(statErr) {
				t.Fatal("revoked permission allowed dispatch", err, revoked, failure, dispatched.Load(), statErr)
			}
		})
	}
}
