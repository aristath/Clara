package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeAutomationToolRetainsOnePreparedMutationAcrossOwnerReplacement(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	scope := j.New("directory", filepath.Join(root, "users/user-1/automations"), "handle", "existing-runtime")
	effect := func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			return j.New("active", []any{}), nil
		}
		if action == "automationContext" {
			return scope, nil
		}
		if action == "agendaChanged" {
			return nil, nil
		}
		t.Fatalf("Unexpected effect %s", action)
		return nil, nil
	}
	h := New(root, app, "user-1", effect)
	t.Cleanup(h.Close)
	args := j.New("name", "Created once", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "record"), "authority", "observation")
	initial := h.InvokeTool(context.Background(), "user-1", "automation_add", args, j.New("callId", "original-automation", "now", float64(1700000000000)))
	next := objectValue(initial.Get("next"))
	if initial.Get("error") != nil || next.Get("prepared") == nil || next.Get("savedValue") == nil {
		t.Fatal(string(j.Encode(initial)))
	}
	originalID := objectValue(next.Get("savedValue")).Get("id")
	h.Close()
	replacement := New(root, app, "user-1", effect)
	t.Cleanup(replacement.Close)
	completed := replacement.InvokeTool(context.Background(), "user-1", "automation_add", nil, j.New("next", next))
	if completed.Get("error") != nil || objectValue(completed.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(completed)))
	}
	result := objectValue(completed.Get("result"))
	if objectValue(objectValue(result.Get("data")).Get("rule")).Get("id") != originalID {
		t.Fatal("Reallocated accepted rule", string(j.Encode(completed)))
	}
	value, err := replacement.automationNative(scope.Copy().Merge(j.New("op", "ruleList")))
	if err != nil || len(values(value)) != 1 {
		t.Fatal("Prepared rule did not publish exactly once", value, err)
	}
	// A lost publication reply must return its original result while leaving
	// a later independent rule edit intact.
	if _, err := replacement.automationApplicationValue("user-1", j.New("op", "change", "scope", scope,
		"args", j.New("id", originalID, "expected_revision", 1, "name", "Newer accepted edit"))); err != nil {
		t.Fatal(err)
	}
	replacement.Close()
	reopened := New(root, app, "user-1", effect)
	t.Cleanup(reopened.Close)
	replayed := reopened.InvokeTool(t.Context(), "user-1", "automation_add", nil, j.New("next", completed.Get("next")))
	if replayed.Has("error") || !j.DeepEqual(replayed.Get("result"), completed.Get("result")) {
		t.Fatal("original accepted rule result lost", string(j.Encode(replayed)))
	}
	rows, err := reopened.automationNative(scope.Copy().Merge(j.New("op", "ruleList")))
	if err != nil || len(values(rows)) != 1 || objectValue(values(rows)[0]).Get("name") != "Newer accepted edit" {
		t.Fatal("stale receipt replaced newer rule", rows, err)
	}
}

func TestAutomationRetryUsesPreparedResultWhenBothReplyAndMirrorWereLost(t *testing.T) {
	for _, domain := range []string{"tool", "tool-invoke"} {
		t.Run(domain, func(t *testing.T) {
			app, _ := filepath.Abs("../../..")
			root := t.TempDir()
			scope := j.New("directory", filepath.Join(root, "automations"), "handle", "original-runtime")
			lost := false
			effect := func(_ context.Context, action, user string, args any) (any, error) {
				switch action {
				case "domainObservations":
					if pending := objectValue(objectValue(args).Get("pending")); pending != nil && pending.Has("savedValue") && !lost {
						lost = true
						return nil, errors.New("Mirror unavailable")
					}
					return j.New("active", []any{}), nil
				case "agendaChanged":
					return nil, nil
				}
				t.Fatalf("Unexpected effect %s", action)
				return nil, nil
			}
			h := New(root, app, "user-1", effect)
			t.Cleanup(h.Close)
			ctx := WithConsumer(context.Background(), storage.WriterIdentity(os.Getpid()))
			input := j.New("domain", domain, "op", "automation_add", "user", "user-1", "scope", scope,
				"callId", "lost-automation", "args", j.New("name", "Create once", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "record"), "authority", "observation"))
			prepared := h.privateRequest(ctx, input)
			next := objectValue(prepared.Get("next"))
			if !lost || next.Get("prepared") == nil || next.Get("savedValue") == nil {
				t.Fatalf("Did not lose accepted preparation: %s", j.Encode(prepared))
			}
			id := objectValue(next.Get("savedValue")).Get("id")
			// The live client received neither a useful reply nor a mirrored
			// continuation. Only the existing owner's pending call knows it.
			replayed := h.privateRequest(ctx, input)
			if replayed.Get("error") != nil || objectValue(objectValue(objectValue(replayed.Get("result")).Get("data")).Get("rule")).Get("id") != id {
				t.Fatalf("Original prepared result was lost: %s", j.Encode(replayed))
			}
			if domain == "tool-invoke" {
				ack := h.privateRequest(ctx, input.Copy().Merge(j.New("context", j.New("acknowledged", true), "next", replayed.Get("next"))))
				if ack.Get("error") != nil || ack.Get("next") != nil {
					t.Fatalf("Acknowledgement was ignored: %s", j.Encode(ack))
				}
			}
			rows, err := h.automationNative(scope.Copy().Merge(j.New("op", "ruleList")))
			if err != nil || len(values(rows)) != 1 || objectValue(values(rows)[0]).Get("id") != id {
				t.Fatalf("Rule was repeated or lost: %v %v", rows, err)
			}
		})
	}
}

func TestNativeAutomationQueryRejectsAReplacementEmptyStore(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	directory := filepath.Join(root, "users/user-1/automations")
	scope := j.New("directory", directory, "handle", "existing-runtime")
	var checkpoint *j.Object
	effect := func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			return j.New("agenda", checkpoint, "active", []any{}), nil
		}
		if action == "automationContext" {
			return scope, nil
		}
		if action == "agendaChanged" {
			return nil, nil
		}
		t.Fatalf("Unexpected effect %s", action)
		return nil, nil
	}
	original := New(root, app, "user-1", effect)
	args := j.New("name", "Keep known rule", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "record"), "authority", "observation")
	prepared := original.InvokeTool(context.Background(), "user-1", "automation_add", args, j.New("callId", "seed-automation"))
	saved := original.InvokeTool(context.Background(), "user-1", "automation_add", nil, j.New("next", prepared.Get("next")))
	if saved.Get("error") != nil {
		t.Fatal(string(j.Encode(saved)))
	}
	checkpoint = original.agendaCheckpoint()
	original.Close()
	if err := os.Rename(directory, directory+"-original"); err != nil {
		t.Fatal(err)
	}
	replacementData := New(root, app, "user-1", nil)
	if _, err := replacementData.automationNative(scope.Copy().Merge(j.New("op", "filesEnsure"))); err != nil {
		t.Fatal(err)
	}
	replacementData.Close()
	replacement := New(root, app, "user-1", effect)
	t.Cleanup(replacement.Close)
	if err := replacement.restoreObservations(context.Background()); err != nil {
		return
	}
	reply := replacement.InvokeTool(context.Background(), "user-1", "automation_query", j.New(), j.New("scope", scope.Copy().Merge(j.New("established", true)), "callId", "read-existing-automation"))
	if reply.Get("error") == nil {
		t.Fatalf("Replacement automation data became an authoritative empty snapshot: %s", j.Encode(reply))
	}
}
