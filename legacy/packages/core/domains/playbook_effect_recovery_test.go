package domains

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The predecessor lost a formatting-worker reply after shell completion. The
// formatter is now embedded; interrupt its actual Core owner at that boundary
// while the existing physical receipt and sole canonical store remain alive.
func TestNativePlaybookRestoresAcceptedShellBeforeLocalPresentation(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("shell recovery invoked inference") })
	h := f.pump.x.handler
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	book := objectValue(f.request.Get("playbook"))
	book.Set("steps", []any{j.New("id", "shell", "type", "shell", "config", j.New("command", "printf x >> effect; printf 'Accepted output'"))})
	dispatched, interrupt := 0, true
	nativePlaybookProcessTransport(t, h, func(effect, _ *j.Object) error {
		if effect.Get("kind") == "shell" {
			dispatched++
			if interrupt {
				interrupt = false
				return f.pump.x.host.Detach(t.Context())
			}
		}
		return nil
	})
	_, err := f.pump.runNative(t.Context(), f.request)
	if !errors.Is(err, conversations.ErrJobDetached) || interrupt || dispatched != 1 {
		t.Fatal("accepted process/Core-loss boundary was not exercised", err, interrupt, dispatched)
	}
	observed, err := h.callback(t.Context(), "domainObservations", "user-1", j.New("lookupCall", "root-invocation"))
	if err != nil {
		t.Fatal(err)
	}
	var retained *j.Object
	for _, value := range values(objectValue(observed).Get("active")) {
		frame := objectValue(value)
		if frame.Get("callId") == "root-invocation" {
			retained = objectValue(j.Clone(frame))
		}
	}
	if retained == nil {
		t.Fatal("physical host lost the original cursor observation")
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", h.effect)
	t.Cleanup(replacement.Close)
	replacement.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	x, err := replacement.executionOwner(t.Context(), j.New("executionHost", "physical"))
	if err != nil {
		t.Fatal(err)
	}
	f.pump = &playbookPump{x: x, user: "user-1", frame: retained}
	status, err := f.pump.runNative(t.Context(), f.request)
	count, readErr := os.ReadFile(filepath.Join(dir, "effect"))
	if err != nil || status != "done" || dispatched != 1 || readErr != nil || string(count) != "x" ||
		f.call("getPlaybookStepOutput", "run", "shell") != "Accepted output" || objectValue(f.call("getPlaybookRun", "run")).Get("status") != "succeeded" {
		t.Fatal("local presentation lost or repeated the accepted process", err, status, dispatched, readErr, string(count))
	}
}
