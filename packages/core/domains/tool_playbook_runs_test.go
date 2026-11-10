package domains

import (
	"context"

	"path/filepath"

	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestManualPlaybookToolKeepsExplicitRunIdentity(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	input := j.New("callId", "manual-replay", "pathsPrepared", true, "parentJobId", "existing-manual-run")
	reply := h.InvokeTool(context.Background(), "user-1", "run_playbook", j.New("playbook_id", "identity-seeds"), input)
	effect := objectValue(objectValue(reply.Get("next")).Get("effect"))
	if effect.Get("kind") != "playbook-run" || effect.Get("runId") != "existing-manual-run" {
		t.Fatal("Manual replay lost the predecessor's explicit run identity", string(j.Encode(reply)))
	}
}
