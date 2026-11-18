package domains

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePrivateToolsKeepRootControlsOutOfBranchesAndHonorExplicitDenials(t *testing.T) {
	for _, profile := range []string{"inner_thought", "inner_autonomy"} {
		t.Run(profile, func(t *testing.T) {
			h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Tool discovery generated inference") })
			meta := j.New("system", j.New("kind", "inner_thought", "ownerUserId", "clara"))
			if profile == "inner_autonomy" {
				meta = j.New("system", j.New("kind", "autonomy", "autonomyKind", "generic", "ownerUserId", "clara"))
			}
			seedThinkingChat(t, h, "clara", "root", meta, 1000)
			c, err := h.prepareChatContext(t.Context(), "clara", j.New("sessionId", "root", "messages", []any{}), "private-root")
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := c.exposure.close(); err != nil {
					t.Error(err)
				}
			}()
			visible, err := c.exposure.definitions("visible")
			if err != nil {
				t.Fatal(err)
			}
			names := toolDefinitionNames(visible)
			if !slices.Contains(names, any("presence_write")) || !slices.Contains(names, any("display_status")) || slices.Contains(names, any("inner_thought_terminate")) != (profile == "inner_thought") {
				t.Fatal("Private root controls changed", profile, names)
			}
			for _, name := range []string{"display_set", "display_attention"} {
				if slices.Contains(names, any(name)) != (profile == "inner_autonomy") {
					t.Fatal("Private root display scope changed", profile, name)
				}
			}
			catalog, err := c.exposure.definitions("catalog")
			if err != nil {
				t.Fatal(err)
			}
			available := toolDefinitionNames(catalog)
			for _, name := range []string{"read_file", "list_directory", "propose_identity_edit"} {
				if !slices.Contains(available, any(name)) {
					t.Fatal("Private allowed tool disappeared", profile, name)
				}
			}
			for _, row := range []struct{ name, group string }{{"run_shell", "shell"}, {"write_file", "files"}, {"generate_speech", "voice"}} {
				if slices.Contains(available, any(row.name)) {
					t.Fatal("Denied private tool advertised", profile, row.name)
				}
				discovered, err := c.exposure.policy("discover", j.New("group", row.group))
				if err != nil || strings.Contains(string(j.Encode(discovered)), `"name":"`+row.name+`"`) {
					t.Fatal("Denied tool escaped discovery", profile, row.name, err)
				}
				denied := h.InvokeTool(t.Context(), "clara", row.name, j.New(), j.New("profile", profile, "sessionId", "root", "callId", "forged-"+row.name))
				if !strings.Contains(stringValue(denied.Get("error")), "denied") {
					t.Fatal("Guessed execution bypassed private permissions", row.name, denied)
				}
			}
			seedThinkingChat(t, h, "clara", "branch", j.New("system", j.New("kind", "worker", "jobId", "private-branch", "ownerUserId", "clara", "profile", profile)), 1000)
			branch, err := h.prepareChatContext(t.Context(), "clara", j.New("sessionId", "branch", "messages", []any{}), "private-branch")
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := branch.exposure.close(); err != nil {
					t.Error(err)
				}
			}()
			definitions, err := branch.exposure.definitions("catalog")
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"inner_thought_return", "inner_thought_terminate", "inner_thought_source", "display_set", "display_attention", "autonomy_rest"} {
				if slices.Contains(toolDefinitionNames(definitions), any(name)) {
					t.Fatal("Branch advertised its parent's control", name)
				}
				if _, err := branch.exposure.policy("authorize", j.New("name", name)); err == nil {
					t.Fatal("Branch guessed its parent's control", name)
				}
			}
			deniedNames := j.New("presence_write", "deny", "display_set", "deny", "display_attention", "deny", "propose_identity_edit", "deny")
			permissions := j.New("profiles", j.New(profile, j.New("tools", deniedNames)))
			thinkingDevice(t, h, j.New("toolPermissions", permissions))
			c.settings.Set("toolPermissions", permissions)
			definitions, err = c.exposure.definitions("catalog")
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range deniedNames.Keys() {
				if slices.Contains(toolDefinitionNames(definitions), any(name)) {
					t.Fatal("Explicit denial remained exposed", name)
				}
				denied := h.InvokeTool(t.Context(), "clara", name, j.New(), j.New("profile", profile, "sessionId", "root", "callId", "blacklisted-"+name))
				if !strings.Contains(stringValue(denied.Get("error")), "denied") {
					t.Fatal("Explicit denial did not protect execution", name, denied)
				}
			}
		})
	}
}
