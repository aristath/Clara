package domains

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Port the old tool-publication driver's publish/abandon assertions at the real
// canonical consumer boundary. A browser disconnect is not that boundary.
func TestNativePlaybookToolReceiptWaitsForCanonicalPublication(t *testing.T) {
	for _, publish := range []bool{false, true} {
		t.Run(map[bool]string{false: "abandon", true: "publish"}[publish], func(t *testing.T) {
			h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("publication invoked inference") })
			x, err := h.executionOwner(t.Context(), j.New("executionHost", "queue-provider"))
			if err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			path := filepath.Join(dir, "original.txt")
			if err := os.WriteFile(path, []byte("Saved result"), 0600); err != nil {
				t.Fatal(err)
			}
			owner := j.New("userId", "user-1", "runId", "actual-run", "profile", "playbooks", "workspace", dir)
			settings := objectValue(h.setting("user-1", "load", nil).Get("result")).Copy().Merge(j.New("workspace", dir))
			scope := j.New("profile", "playbooks", "settings", settings)
			e := &chatExposure{h: h, ctx: t.Context(), user: "user-1", settings: settings, scope: scope, toolContext: j.New("modelFacing", false, "profile", "playbooks", "workspace", dir), pinned: true}
			publication := j.New("name", "read_file", "callId", "actual-call", "owner", owner)
			published, acknowledgements := false, 0
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				if action == "domainObservations" && objectValue(args).Get("settled") == "actual-run:actual-call" {
					if !published {
						t.Error("tool receipt retired before canonical publication")
					}
					acknowledgements++
				}
				return original(ctx, action, user, args)
			}
			a := &playbookActions{p: &playbookPump{x: x, user: "user-1"}, calls: map[any]*playbookAction{}, controls: map[string][]*playbookAction{}}
			stopped := errors.New("canonical publication stopped")
			step := j.New("id", "tool", "label", "Tool", "type", "tool", "config", j.New("tool", "read_file", "args", j.New("path", path)))
			err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", []any{step}), playbooks.ExecutionHost{
				Execute: func(call, _ *j.Object, _ *playbooks.ExecutionControl, _ func(*j.Object) error) (string, error) {
					value, err := e.dispatch("read_file", j.New("path", path), "actual-call", owner, nil, 0)
					if err != nil {
						return "", err
					}
					frame := j.New("callId", "hosted-tool", "playbookAgent", j.New("publications", []any{publication}))
					entry := &playbookAction{frame: frame, done: make(chan struct{})}
					a.mu.Lock()
					a.calls[call.Get("id")] = entry
					a.controls[stringValue(call.Get("control"))] = []*playbookAction{entry}
					a.mu.Unlock()
					call.Set("dispatched", true)
					return stringValue(objectValue(value).Get("text")), nil
				},
				Emit: func(event *j.Object) error {
					if event.Get("type") == "node:complete" {
						if acknowledgements != 0 || event.Get("output") != "Saved result" {
							t.Error("completion changed or was acknowledged early", acknowledgements, string(j.Encode(event)))
						}
						if !publish {
							return stopped
						}
						published = true
					}
					return nil
				}, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
			})
			if publish && (err != nil || acknowledgements != 1) || !publish && (!errors.Is(err, stopped) || acknowledgements != 0) {
				t.Fatal("canonical acknowledgement boundary changed", err, acknowledgements)
			}
			observation, err := h.callback(t.Context(), "domainObservations", "user-1", j.New("lookupCall", "actual-run:actual-call"))
			if err != nil || (len(values(objectValue(observation).Get("active"))) == 0) != publish {
				t.Fatal("accepted tool receipt lifetime changed", err, string(j.Encode(observation)))
			}
		})
	}
}
