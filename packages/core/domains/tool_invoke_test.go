package domains

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func invokeUntilCompleted(t *testing.T, h *Handler, ctx context.Context, user, name string, args, fields *j.Object) *j.Object {
	t.Helper()
	fields = fields.Copy()
	for count := 0; count < 16; count++ {
		reply := h.InvokeTool(ctx, user, name, args, fields)
		next := objectValue(reply.Get("next"))
		if next == nil || next.Get("completed") != nil || next.Get("effect") != nil {
			return reply
		}
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
		fields.Set("next", next)
	}
	t.Fatal("invocation did not reach a result or effect")
	return nil
}

func TestNativeInvocationKeepsPreparedLiteralPathsAndInvalidJSONOutcomes(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, marker := range []string{"{{playbook-id}}", "PLAYBOOK_CWD"} {
		path := filepath.Join(h.root, marker+".txt")
		if err := os.WriteFile(path, []byte("Literal prepared path"), 0600); err != nil {
			t.Fatal(err)
		}
		reply := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_file", j.New("path", path), j.New("callId", marker, "pathsPrepared", true, "playbookId", "must-not-replace-the-literal"))
		if reply.Has("error") || reply.Get("result") != "Literal prepared path" {
			t.Fatal("prepared file path expanded again", string(j.Encode(reply)))
		}
	}
	invalid := h.InvokeTool(t.Context(), "user-1", "scratchpad_read", j.New("path", j.New("bad", true)), j.New("callId", "invalid-scratchpad-path"))
	if invalid.Get("error") == nil {
		t.Fatal("object path reached scratchpad storage")
	}
	written := invokeUntilCompleted(t, h, t.Context(), "user-1", "scratchpad_json_write", j.New("path", "omitted.json"), j.New("callId", "write-omitted"))
	if written.Has("error") {
		t.Fatal(string(j.Encode(written)))
	}
	first := invokeUntilCompleted(t, h, t.Context(), "user-1", "scratchpad_json_read", j.New("path", "omitted.json"), j.New("callId", "read-invalid"))
	if first.Get("name") != "SyntaxError" || first.Get("error") == nil {
		t.Fatal("invalid stored JSON lost original syntax failure", string(j.Encode(first)))
	}
	path := filepath.Join(h.root, "scratchpad/user-1/omitted.json")
	if err := os.WriteFile(path, []byte(`{"later":"repair"}`), 0600); err != nil {
		t.Fatal(err)
	}
	replacement := New(h.root, h.appRoot, "user-1", nil)
	t.Cleanup(replacement.Close)
	replay := replacement.InvokeTool(t.Context(), "user-1", "scratchpad_json_read", j.New("path", "different.json"), j.New("next", first.Get("next")))
	if replay.Get("error") != first.Get("error") || replay.Get("name") != "SyntaxError" {
		t.Fatal("accepted JSON failure changed after repair", string(j.Encode(replay)))
	}
}

func TestNativeAgendaToolCallersUseSharedStoresWithoutCreatingChatStorage(t *testing.T) {
	h := taskApplication(t, t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for _, test := range []struct {
		name, domain string
		args         *j.Object
	}{
		{"todo_add", "todos", j.New("title", "Canonical shared todo")},
		{"event_item_add", "events", j.New("title", "Canonical shared event", "at", j.New("year", 2026, "month", 11, "day", 8, "hour", 9, "timeZone", "Europe/Athens"))},
	} {
		reply := invokeUntilCompleted(t, h, t.Context(), "user-1", test.name, test.args, j.New("callId", test.name, "profile", "chat"))
		if reply.Has("error") || objectValue(objectValue(objectValue(reply.Get("result")).Get("data")).Get("item")).Get("id") != float64(1) {
			t.Fatal("native agenda tool did not publish shared item", string(j.Encode(reply)))
		}
		item, err := h.agendaRunContext(t.Context(), test.domain, "get", j.New("directory", filepath.Join(h.root, "shared", test.domain), "id", 1))
		if err != nil || objectValue(item).Get("title") != test.args.Get("title") {
			t.Fatal("tool used authorization chat directory as its store", test.domain, err)
		}
	}
	if _, err := os.Stat(filepath.Join(h.root, "users/user-1/chats")); !os.IsNotExist(err) {
		t.Fatal("agenda caller created an authorization chat store", err)
	}
}

func TestNativeInvocationRetainsAcceptedFileResultUntilCanonicalJobAcknowledgement(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	var retained *j.Object
	settled := false
	effect := func(_ context.Context, action, user string, raw any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("Unexpected effect %s", action)
		}
		fields := objectValue(raw)
		if pending := objectValue(fields.Get("pending")); pending != nil {
			retained = j.Clone(pending).(*j.Object)
		}
		if fields.Has("settled") {
			settled = true
		}
		return nil, nil
	}
	h := New(root, app, "user-1", effect)
	t.Cleanup(h.Close)
	path := filepath.Join(root, "note")
	if err := os.WriteFile(path, []byte("Original "), 0600); err != nil {
		t.Fatal(err)
	}
	args := j.New("path", path, "content", "accepted", "append", "on")
	fields := j.New("callId", "native-file-result")
	reply := invokeUntilCompleted(t, h, context.Background(), "user-1", "write_file", args, fields)
	if reply.Get("error") != nil || objectValue(reply.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(reply)))
	}
	if retained == nil || retained.Get("completed") == nil || settled {
		t.Fatal("result was not retained until its job settles")
	}
	if err := os.WriteFile(path, []byte("A newer independent edit"), 0600); err != nil {
		t.Fatal(err)
	}
	h2 := New(root, app, "user-1", effect)
	t.Cleanup(h2.Close)
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	fields.Set("next", retained)
	recovered := h2.InvokeTool(cancelled, "user-1", "write_file", j.New("path", "ignored", "content", "ignored"), fields)
	if !j.DeepEqual(recovered.Get("result"), reply.Get("result")) || settled {
		t.Fatal(string(j.Encode(recovered)))
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "A newer independent edit" {
		t.Fatal("accepted result replay rewrote newer bytes", err)
	}
	fields.Set("acknowledged", true)
	ack := h2.InvokeTool(cancelled, "user-1", "write_file", nil, fields)
	if ack.Get("next") != nil || !j.DeepEqual(ack.Get("result"), reply.Get("result")) || !settled {
		t.Fatal(string(j.Encode(ack)))
	}
}

func TestNativeInvocationChecksPermissionsBeforePreparingWritesAndBindsContinuationIdentity(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	scope := j.New("profile", "chat", "settings", j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New("scratchpad_write", "deny"))))))
	denied := h.InvokeTool(context.Background(), "user-1", "scratchpad_write", j.New("path", "note", "content", "Denied"), j.New("permissionScope", scope))
	if !strings.Contains(stringValue(denied.Get("error")), "denied") {
		t.Fatal(string(j.Encode(denied)))
	}
	if _, err := os.Stat(filepath.Join(root, "scratchpad")); !os.IsNotExist(err) {
		t.Fatal("denied call initialized storage", err)
	}
	allowed := invokeUntilCompleted(t, h, context.Background(), "user-1", "scratchpad_write", j.New("path", "note", "content", "Accepted"), j.New("callId", "original"))
	next := allowed.Get("next")
	for _, changed := range []struct{ user, name, call string }{{"other", "scratchpad_write", "original"}, {"user-1", "scratchpad_read", "original"}, {"user-1", "scratchpad_write", "different"}} {
		reply := h.InvokeTool(context.Background(), changed.user, changed.name, nil, j.New("next", next, "callId", changed.call))
		if reply.Get("error") != "Tool continuation belongs to its original invocation" {
			t.Fatal(string(j.Encode(reply)))
		}
	}
}

func TestNativeInvocationAcceptsOneTypedReviewOutcomeAndRetainsItsResult(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	args := j.New("key", "user", "rationale", "Keep the approved profile", "content", "Accepted profile content")
	fields := j.New("callId", "native-review", "agentRunner", true)
	prepared := h.InvokeTool(context.Background(), "user-1", "propose_identity_edit", args, fields)
	next := objectValue(prepared.Get("next"))
	effect := objectValue(next.Get("effect"))
	if prepared.Get("error") != nil || effect.Get("kind") != "agent" || objectValue(effect.Get("options")).Get("agent") != "magi" {
		t.Fatal(string(j.Encode(prepared)))
	}
	fields.Set("next", next)
	if waiting := h.InvokeTool(context.Background(), "user-1", "propose_identity_edit", args, fields); !j.DeepEqual(waiting.Get("next"), next) {
		t.Fatal("waiting replaced the physical effect")
	}
	fields.Set("outcome", j.New("result", "CONSENSUS: approve"))
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	accepted := invokeUntilCompleted(t, h, context.Background(), "user-1", "propose_identity_edit", nil, fields)
	if accepted.Get("error") != nil || !strings.Contains(stringValue(accepted.Get("result")), "approve") || objectValue(accepted.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(accepted)))
	}
	h2 := New(root, app, "user-1", nil)
	t.Cleanup(h2.Close)
	fields.Set("next", accepted.Get("next"))
	fields.Del("outcome")
	recovered := h2.InvokeTool(cancelled, "user-1", "propose_identity_edit", nil, fields)
	if recovered.Get("error") != nil || !j.DeepEqual(recovered.Get("result"), accepted.Get("result")) || objectValue(recovered.Get("next")).Get("effect") != nil {
		t.Fatal(string(j.Encode(recovered)))
	}
	stored := h2.privateCall(j.New("domain", "identity", "op", "read", "target", "user", "user", "user-1"))
	revision := objectValue(stored.Get("result"))
	if stored.Has("error") || revision.Get("content") != "Accepted profile content" || contextNumber(revision.Get("version")) != 1 {
		t.Fatal("replayed review lost content or published another revision", string(j.Encode(stored)))
	}
}

func TestNativeInvocationExpandsPathsAndRechecksLivePermissionsAfterCwdCallback(t *testing.T) {
	for _, denied := range []bool{false, true} {
		t.Run(string(j.Encode(denied)), func(t *testing.T) {
			root, output := t.TempDir(), t.TempDir()
			app, _ := filepath.Abs("../../..")
			h := New(root, app, "user-1", nil)
			t.Cleanup(h.Close)
			fields := j.New("callId", "resolved-cwd", "cwdResolver", true, "permissionScope", j.New("profile", "playbooks", "settings", j.New()))
			args := j.New("path", `Playbook_CWD("recipe")/note.txt`, "content", "Canonical bytes")
			prepared := h.InvokeTool(context.Background(), "user-1", "write_file", args, fields)
			next := objectValue(prepared.Get("next"))
			if objectValue(next.Get("effect")).Get("kind") != "playbook-cwd" || objectValue(next.Get("effect")).Get("playbookId") != "recipe" {
				t.Fatal(string(j.Encode(prepared)))
			}
			if denied {
				settings := j.New("toolPermissions", j.New("profiles", j.New("playbooks", j.New("default", "allow", "tools", j.New("write_file", "deny")))))
				saved := finishDomain(h, j.New("domain", "settings", "op", "write-device", "user", "user-1", "callId", "changed-permissions", "value", settings))
				if saved.Get("error") != nil {
					t.Fatal(string(j.Encode(saved)))
				}
			}
			fields.Set("next", next)
			fields.Set("outcome", j.New("result", output))
			result := invokeUntilCompleted(t, h, context.Background(), "user-1", "write_file", j.New("path", "ignored"), fields)
			data, err := os.ReadFile(filepath.Join(output, "note.txt"))
			if denied {
				if !strings.Contains(stringValue(result.Get("error")), "denied") || !os.IsNotExist(err) {
					t.Fatal("permission edit allowed publication", string(j.Encode(result)), err)
				}
			} else if result.Get("error") != nil || err != nil || string(data) != "Canonical bytes" {
				t.Fatal(string(j.Encode(result)), err)
			}
		})
	}
}

func TestNativeInvocationCannotRestartWorkWhenRecoveryOrAcknowledgementIsUnavailable(t *testing.T) {
	root, output := t.TempDir(), t.TempDir()
	app, _ := filepath.Abs("../../..")
	unavailable := true
	h := New(root, app, "user-1", func(_ context.Context, action, user string, raw any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("Unexpected callback %s", action)
		}
		if unavailable {
			return nil, errors.New("Existing invocation receipts unavailable")
		}
		return j.New("active", []any{}), nil
	})
	t.Cleanup(h.Close)
	path := filepath.Join(output, "untouched")
	args := j.New("path", path, "content", "Must not be dispatched")
	fields := j.New("callId", "lookup-required")
	reply := h.InvokeTool(context.Background(), "user-1", "write_file", args, fields)
	if reply.Get("code") != "TOOL_RECOVERY_UNAVAILABLE" || reply.Get("retryable") != true || reply.Get("next") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	unavailable = false
	fields.Set("acknowledged", true)
	for count := 0; count < 2; count++ {
		ack := h.InvokeTool(context.Background(), "user-1", "write_file", args, fields)
		if ack.Get("error") != nil || ack.Get("next") != nil || ack.Get("acknowledged") != true {
			t.Fatal(string(j.Encode(ack)))
		}
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("acknowledgement/recovery dispatched a fresh action", err)
	}
}

func TestNativeInvocationCancellationAfterReviewPreservesOutcomeWithoutPublishingIdentity(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	fields := j.New("callId", "cancelled-review", "agentRunner", true)
	prepared := h.InvokeTool(context.Background(), "user-1", "propose_identity_edit", j.New("key", "user", "rationale", "A proposed edit", "content", "Not yet accepted"), fields)
	fields.Set("next", prepared.Get("next"))
	fields.Set("outcome", j.New("result", "CONSENSUS: approve"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := h.InvokeTool(ctx, "user-1", "propose_identity_edit", nil, fields)
	completed := objectValue(objectValue(result.Get("next")).Get("completed"))
	if completed.Get("code") != "ABORT_ERR" || completed.Get("result") != "CONSENSUS: approve" || objectValue(result.Get("next")).Get("effect") != nil {
		t.Fatal(string(j.Encode(result)))
	}
	if _, err := os.Stat(filepath.Join(root, "users/user-1/identity/user")); !os.IsNotExist(err) {
		t.Fatal("cancelled review published a new identity", err)
	}
}

func TestNativeInvocationUnknownNamesDoNotReachDomainCallbacks(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	reply := h.InvokeTool(context.Background(), "user-1", "cooking_not_registered", j.New(), nil)
	if reply.Get("error") != nil || !reply.Has("result") || reply.Get("result") != nil || h.cooking.engine != nil {
		t.Fatal(string(j.Encode(reply)))
	}
}

func TestNativeInvocationRestoresSpecialNumbersBeforeReturningAnAcceptedReceipt(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	receipt := j.New("domain", "tool-invoke", "op", "write_file", "user", "user-1", "callId", "encoded-outcome", "toolInvocation", j.New("user", "user-1", "name", "write_file"), "completed", j.New("result", j.New("infinite", math.Inf(1), "negativeZero", math.Copysign(0, -1))))
	safe, numbers := j.EncodeSpecialNumbers(receipt)
	encoded := objectValue(safe)
	encoded.Set("numbers", numbers)
	result := objectValue(h.privateCall(encoded).Get("result"))
	if !math.IsInf(contextNumber(result.Get("infinite")), 1) || !math.Signbit(contextNumber(result.Get("negativeZero"))) {
		t.Fatal("accepted result lost its typed numbers")
	}
}

func TestNativeInvocationRegistrationFreezesContextWithoutGrantingAdmission(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	skill := j.New("name", "original", "content", "Original instructions", "description", "A selected skill")
	fields := j.New("callId", "held-context", "prepareOnly", true, "skills", []any{skill}, "modelFacing", true, "maxResultBytes", 4096, "reasoningLevels", []any{"low", "high"}, "selectedMcp", j.New("id", "original-binding"))
	args := j.New("name", "original")
	registered := h.InvokeTool(context.Background(), "user-1", "load_skill", args, fields)
	next := objectValue(registered.Get("next"))
	if next.Get("stage") != "registered" || next.Get("effect") != nil || registered.Has("result") {
		t.Fatal(string(j.Encode(registered)))
	}
	skill.Set("name", "replaced")
	skill.Set("content", "Replaced instructions")
	args.Set("name", "replaced")
	objectValue(fields.Get("selectedMcp")).Set("id", "replaced-binding")
	recovered := h.privateCall(next)
	held := objectValue(recovered.Get("next"))
	if held.Get("stage") != "registered" || held.Get("effect") != nil || recovered.Has("result") {
		t.Fatal("recovery granted tool admission")
	}
	frozen := objectValue(held.Get("context"))
	if frozen.Get("modelFacing") != true || frozen.Get("maxResultBytes") != float64(4096) || objectValue(frozen.Get("selectedMcp")).Get("id") != "original-binding" {
		t.Fatal("runtime context changed after registration")
	}
	fields = j.New("callId", "held-context", "next", held, "dispatch", true, "skills", []any{j.New("name", "replacement", "content", "Unrelated")})
	result := invokeUntilCompleted(t, h, context.Background(), "user-1", "load_skill", args, fields)
	if result.Get("error") != nil || !strings.Contains(stringValue(result.Get("result")), "Original instructions") || strings.Contains(stringValue(result.Get("result")), "Replaced instructions") {
		t.Fatal(string(j.Encode(result)))
	}
	queued := h.InvokeTool(context.Background(), "user-1", "write_file", j.New("path", `Playbook_CWD("unstarted")/note`, "content", "Never dispatched"), j.New("callId", "cancel-queued", "prepareOnly", true, "cwdResolver", true))
	if objectValue(queued.Get("next")).Get("effect") != nil {
		t.Fatal("registration prepared paths before admission")
	}
	ack := h.InvokeTool(context.Background(), "user-1", "write_file", nil, j.New("callId", "cancel-queued", "next", queued.Get("next"), "acknowledged", true))
	if ack.Get("error") != nil || ack.Get("next") != nil || ack.Get("acknowledged") != true {
		t.Fatal(string(j.Encode(ack)))
	}
}

func TestNativeInvocationDistinguishesReceiptFailureFromTheAcceptedOutcome(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, outcome := range []*j.Object{
		j.New("result", "Accepted workflow output"),
		j.New("error", "Same failure", "code", "PROVIDER_UNCERTAIN", "result", "Useful partial output"),
	} {
		t.Run(stringValue(outcome.Get("code")), func(t *testing.T) {
			blocked := true
			h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action != "domainObservations" {
					t.Fatalf("Unexpected effect: %s", action)
				}
				pending := objectValue(objectValue(args).Get("pending"))
				if blocked && pending.Get("completed") != nil {
					return nil, errors.New("Same failure")
				}
				return j.New("active", []any{}), nil
			})
			t.Cleanup(h.Close)
			initial := h.InvokeTool(context.Background(), "user-1", "repeat", j.New("count", float64(1), "body", j.New("prompt", "Original")), j.New("callId", "receipt-failure"))
			if objectValue(objectValue(initial.Get("next")).Get("effect")).Get("kind") != "workflow" {
				t.Fatal(string(j.Encode(initial)))
			}
			failed := h.InvokeTool(context.Background(), "user-1", "repeat", nil, j.New("next", initial.Get("next"), "outcome", outcome))
			next := objectValue(failed.Get("next"))
			if failed.Get("receiptPending") != true || failed.Get("error") != "Same failure" || !j.DeepEqual(next.Get("completed"), outcome) {
				t.Fatal("Receipt failure replaced the accepted outcome", string(j.Encode(failed)))
			}
			blocked = false
			recovered := h.InvokeTool(context.Background(), "user-1", "repeat", nil, j.New("next", next))
			if recovered.Has("receiptPending") || !j.DeepEqual(objectValue(recovered.Get("next")).Get("completed"), outcome) || recovered.Get("error") != outcome.Get("error") || recovered.Get("result") != outcome.Get("result") {
				t.Fatal("Receipt repair changed the action or retained its transport error", string(j.Encode(recovered)))
			}
		})
	}
}
