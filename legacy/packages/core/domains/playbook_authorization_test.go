package domains

import (
	"context"
	"net/http"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookPreparationPreservesWholeDefinitionAuthorization(t *testing.T) {
	data := `[{"label":"other-user","scope":{"profile":"inner_thought","settings":{"toolPermissions":{"profiles":{"inner_thought":{"default":"allow","tools":{"generate_image":"allow"}}}}}},"playbook":{"id":"generate-clara-image","name":"Generate an image","runAs":"user-1","playbookDir":"/controlled/copy","steps":[{"id":"orchestrator","type":"orchestrator","file":"playbook.js"}]},"expected":{"error":"Inner playbooks must retain Clara as their execution user."}},{"label":"tool-allowed","scope":{"profile":"inner_thought","settings":{"toolPermissions":{"profiles":{"inner_thought":{"default":"deny","tools":{"read_file":"allow"}}}}}},"playbook":{"id":"generate-clara-image","name":"Generate an image","runAs":"caller","playbookDir":"/controlled/copy","steps":[{"type":"tool","config":{"tool":"read_file"}}]},"expected":{"value":null}},{"label":"nested-condition","scope":{"profile":"inner_thought","settings":{"toolPermissions":{"profiles":{"inner_thought":{"default":"allow","tools":{"write_file":"deny"}}}}}},"playbook":{"id":"generate-clara-image","name":"Generate an image","runAs":"caller","playbookDir":"/controlled/copy","steps":[{"type":"condition","yes":[],"no":[{"type":"loop","body":[{"type":"until","body":[{"type":"tool","config":{"tool":"write_file"}}]}]}]}]},"expected":{"error":"Tool \"write_file\" is denied for Inner thoughts."}}]`
	decoded, err := j.Decode([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	captures := values(decoded)
	for _, value := range captures {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("authorization dispatched inference") })
			h := f.pump.x.handler
			// Supply a prepared target so validation cannot mask authorization.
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
