package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestIdentityReviewRetainsAcceptedRejectionDuringStringRepair(t *testing.T) {
	app := t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(app, "data/llm-strings.json")
	if err := os.WriteFile(path, j.Encode(j.New("strings", j.New())), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	args := j.New("review", j.New("user", "user-1", "key", "soul"), "verdict", "CONSENSUS: reject")
	reply := h.privateCall(j.New("domain", "tool", "op", "finish_identity_edit", "args", args, "callId", "accepted-review"))
	next := objectValue(reply.Get("next"))
	if reply.Get("error") == nil || next == nil || !j.DeepEqual(next.Get("args"), args) {
		t.Fatal("accepted review was discarded during local presentation failure", string(j.Encode(reply)))
	}
	if err := os.WriteFile(path, j.Encode(j.New("strings", j.New("tool_results.identity.rejected", "Retained review: {{verdict}}"))), 0600); err != nil {
		t.Fatal(err)
	}
	recovered := h.privateCall(next)
	result := objectValue(recovered.Get("result"))
	if recovered.Get("error") != nil || result.Get("ok") != false || !strings.Contains(stringValue(result.Get("text")), "CONSENSUS: reject") || objectValue(result.Get("data")).Get("decision") != "reject" {
		t.Fatal("review did not settle after string repair", string(j.Encode(recovered)))
	}
}
