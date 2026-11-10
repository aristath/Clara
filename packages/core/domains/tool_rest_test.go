package domains

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRestToolDoesNotInterpretUnavailableLiveRunAsAbsence(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", func(_ context.Context, action string, _ string, _ any) (any, error) {
		if action == "domainObservations" {
			return nil, errors.New("native observation unavailable")
		}
		return nil, fmt.Errorf("Unexpected callback %s", action)
	})
	defer h.Close()
	reply := h.beginRestTool(context.Background(), j.New("op", "autonomy_rest", "args", j.New("minutes", 0), "context", j.New("sessionId", "held-session", "invocationId", "rest-call"), "directory", filepath.Join(root, "users/user-1/chats"), "callId", "unavailable-rest", "toolInvocation", j.New("user", "user-1", "name", "autonomy_rest")))
	if reply.Get("error") != "native observation unavailable" || objectValue(reply.Get("next")).Get("stage") != "rest-prepare" || objectValue(reply.Get("next")).Get("completed") != nil {
		t.Fatal("Missing snapshot became a terminal absence", string(j.Encode(reply)))
	}
	if _, err := os.Stat(filepath.Join(root, "users", "user-1", "autonomy")); !os.IsNotExist(err) {
		t.Fatal("Unavailable run changed schedule", err)
	}
}
