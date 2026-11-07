package domains

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestAutomationApplicationMatchesCapturedTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/automation-application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixtures, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	for i, value := range arrayValue(fixtures) {
		fixture := objectValue(value)
		scope := j.New("directory", filepath.Join(root, fmt.Sprintf("automations-%d", i)), "handle", "fixture")
		reply := h.privateCall(j.New("domain", "automation-application", "op", "add", "args", fixture.Get("args"), "scope", scope, "now", float64(1793966400000)))
		actual := j.New("ok", reply.Get("error") == nil)
		if reply.Get("error") != nil {
			actual.Set("error", reply.Get("error"))
		} else {
			rule := objectValue(reply.Get("result"))
			rule.Set("id", "<id>")
			actual.Set("result", rule)
		}
		if !j.DeepEqual(actual, fixture.Get("expected")) {
			t.Errorf("case %d, args %s: got %s, want %s", i, j.Encode(fixture.Get("args")), j.Encode(actual), j.Encode(fixture.Get("expected")))
		}
	}
}
