package domains

import (
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"path/filepath"
	"testing"
)

func TestNativeWaitingInvocationRetriesTheFailedReceiptMirror(t *testing.T) {
	for _, held := range []bool{false, true} {
		t.Run(map[bool]string{false: "effect", true: "registered"}[held], func(t *testing.T) {
			app, _ := filepath.Abs("../../..")
			healthy := false
			attempts := 0
			h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action != "domainObservations" {
					t.Fatalf("Unexpected effect %s", action)
				}
				if objectValue(args).Get("pending") != nil {
					attempts++
					if !healthy {
						return nil, errors.New("Receipt unavailable")
					}
				}
				return j.New("active", []any{}), nil
			})
			t.Cleanup(h.Close)
			fields := j.New("callId", "waiting-receipt", "prepareOnly", held)
			name := "repeat"
			args := j.New("count", float64(1), "body", j.New("prompt", "Original"))
			if held {
				name = "load_skill"
				args = j.New("name", "Original")
			}
			first := h.InvokeTool(context.Background(), "user-1", name, args, fields)
			if first.Get("receiptPending") != true {
				t.Fatal(string(j.Encode(first)))
			}
			next := first.Get("next")
			failed := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", next))
			if failed.Get("receiptPending") != true || attempts != 2 {
				t.Fatalf("Waiting frame bypassed a failed mirror: attempts=%d %s", attempts, j.Encode(failed))
			}
			healthy = true
			repaired := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", failed.Get("next")))
			if repaired.Get("receiptPending") != nil || repaired.Get("error") != nil || attempts != 3 {
				t.Fatal(string(j.Encode(repaired)), attempts)
			}
			if held && objectValue(repaired.Get("next")).Get("stage") != "registered" {
				t.Fatal("Recovery dispatched queued work")
			}
			if !held && objectValue(repaired.Get("next")).Get("effect") == nil {
				t.Fatal("Recovery lost pending effect")
			}
		})
	}
}
