package domains

import (
	"context"
	"net/http"
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The existing policy already matches these actual TS captures. The execution
// entry must apply it to the whole definition before admitting any capability,
// including forbidden steps in branches that might not be selected.
func TestNativePlaybookPreparationPreservesWholeDefinitionAuthorization(t *testing.T) {
	raw, err := os.ReadFile("../../conversations/testdata/inner-playbook-policy-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	captures := values(objectValue(decoded).Get("captures"))
	if len(captures) != 22 {
		t.Fatal("actual TS policy capture coverage changed", len(captures))
	}
	for _, value := range captures {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("authorization dispatched inference") })
			h := f.pump.x.handler
			// Policy captures intentionally include minimal, non-executable steps.
			// Keep their definitions exact while supplying an already prepared
			// target, so unrelated validation cannot mask missing authorization.
			target := j.New("id", "policy", "cwd", objectValue(f.request.Get("playbook")).Get("cwd"), "steps", []any{})
			f.request.Set("playbook", row.Get("playbook"))
			scope := objectValue(row.Get("scope"))
			settings := objectValue(f.request.Get("settings")).Copy().Merge(objectValue(scope.Get("settings")))
			f.request.Set("settings", settings)
			acquisitions := 0
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "acquire" {
					acquisitions++
				}
				return original(ctx, action, user, args)
			}
			a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", scope, "ignoreAgentIdle", true))
			expected := stringValue(objectValue(row.Get("expected")).Get("error"))
			if expected != "" {
				if err == nil || err.Error() != expected || acquisitions != 0 {
					t.Fatal("whole-definition permission check was bypassed or delayed", err, expected, acquisitions)
				}
				return
			}
			if err != nil || a == nil {
				t.Fatal("permitted definition was rejected", err)
			}
		})
	}
}
