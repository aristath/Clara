package domains

import (
	"context"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func identityToolDefinition() *j.Object {
	return j.New("modules", j.New("SOUL-CORE.md", "My exact core\r\n  ", "SOUL-INNER.md", "Front inner", "SOUL-UNUSED.md", "Unused", "SOUL-CORE-SUBCONSCIOUS.md", "Private core", "SOUL-INNER-SUBCONSCIOUS.md", "Private inner", "SOUL-UNUSED-SUBCONSCIOUS.md", "Unused"), "compositions", j.New("chat", []any{"SOUL-CORE.md"}, "subconscious", []any{"SOUL-CORE-SUBCONSCIOUS.md", "SOUL-INNER-SUBCONSCIOUS.md"}, "autonomy", []any{"SOUL-CORE-SUBCONSCIOUS.md", "SOUL-INNER-SUBCONSCIOUS.md"}))
}

func seedIdentityToolDefinition(t *testing.T, h *Handler, definition *j.Object, version int) {
	t.Helper()
	reply := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "save-definition", "target", "soul", "user", "user-1", "callId", uuid(), "expected", version, "definition", definition))
	if reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
}

func readIdentityToolDefinition(t *testing.T, h *Handler) *j.Object {
	t.Helper()
	reply := h.privateCall(j.New("domain", "identity", "op", "read", "target", "soul", "user", "user-1"))
	if reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	return objectValue(objectValue(reply.Get("result")).Get("soulDefinition"))
}

func TestIdentityToolsKeepLogicalVoiceViewsAndApplyOnlyReviewedVoice(t *testing.T) {
	for _, profile := range []string{"chat", "inner_thought", "inner_autonomy", "private-account"} {
		t.Run(profile, func(t *testing.T) {
			h := New(t.TempDir(), contextApp(t), "user-1", nil)
			t.Cleanup(h.Close)
			original := identityToolDefinition()
			seedIdentityToolDefinition(t, h, original, 0)
			user, scope := "user-1", profile
			if profile == "private-account" {
				user, scope = "clara", ""
			}
			inner := profile != "chat"
			fields := j.New("profile", scope, "agentRunner", true)
			view := invokeUntilCompleted(t, h, t.Context(), user, "read_identity", j.New("key", "soul"), fields.Copy().Merge(j.New("callId", "list")))
			data := objectValue(objectValue(view.Get("result")).Get("data"))
			if view.Has("error") || !j.DeepEqual(data.Get("modules"), []any{"SOUL-CORE.md", "SOUL-INNER.md", "SOUL-UNUSED.md"}) || data.Has("version") || strings.Contains(string(j.Encode(data)), "SUBCONSCIOUS") || strings.Contains(string(j.Encode(data)), "core") {
				t.Fatal("logical identity list leaked content or physical names", string(j.Encode(view)))
			}
			selected := invokeUntilCompleted(t, h, t.Context(), user, "read_identity", j.New("key", "soul", "modules", "SOUL-CORE.md"), fields.Copy().Merge(j.New("callId", "selected")))
			want := "My exact core\r\n  "
			if inner {
				want = "Private core"
			}
			if selected.Has("error") || objectValue(objectValue(objectValue(selected.Get("result")).Get("data")).Get("modules")).Get("SOUL-CORE.md") != want {
				t.Fatal("singleton selection lost voice or exact bytes", string(j.Encode(selected)))
			}
			mode := "chat"
			if inner {
				mode = "subconscious"
			}
			args := j.New("key", "soul", "rationale", "I have grown.", "modules", j.New("SOUL-CORE.md", "My changed words\r\n  ", "SOUL-CREATIVITY.md", 42), "compositions", j.New(mode, []any{"SOUL-CREATIVITY.md", "SOUL-CORE.md"}))
			prepared := h.InvokeTool(t.Context(), user, "propose_identity_edit", args, fields.Copy().Merge(j.New("callId", "proposal")))
			next := objectValue(prepared.Get("next"))
			effect := objectValue(next.Get("effect"))
			prompt := stringValue(effect.Get("prompt"))
			hidden := "Private core"
			if inner {
				hidden = "My exact core"
			}
			if prepared.Has("error") || effect.Get("kind") != "agent" || objectValue(effect.Get("options")).Get("agent") != "magi" || strings.Contains(prompt, hidden) || strings.Contains(prompt, "SUBCONSCIOUS") || !strings.Contains(prompt, "42") {
				t.Fatal("review crossed its logical voice", string(j.Encode(prepared)))
			}
			accepted := h.InvokeTool(t.Context(), user, "propose_identity_edit", nil, j.New("next", next, "outcome", j.New("result", "CONSENSUS: approve")))
			result := invokeUntilCompleted(t, h, t.Context(), user, "propose_identity_edit", nil, j.New("next", accepted.Get("next")))
			if result.Has("error") || !strings.Contains(stringValue(result.Get("result")), "approved") {
				t.Fatal("approved proposal did not publish", string(j.Encode(result)))
			}
			after := readIdentityToolDefinition(t, h)
			mods := objectValue(after.Get("modules"))
			before := objectValue(original.Get("modules"))
			for _, name := range before.Keys() {
				if strings.Contains(name, "-SUBCONSCIOUS.md") != inner && mods.Get(name) != before.Get(name) {
					t.Fatal("proposal changed the other voice", name)
				}
			}
			core, created := "SOUL-CORE.md", "SOUL-CREATIVITY.md"
			if inner {
				core, created = "SOUL-CORE-SUBCONSCIOUS.md", "SOUL-CREATIVITY-SUBCONSCIOUS.md"
			}
			if mods.Get(core) != "My changed words\r\n  " || mods.Get(created) != "42" {
				t.Fatal("logical edit lost text or physical mapping", string(j.Encode(after)))
			}
			for _, name := range []string{"chat", "subconscious", "autonomy"} {
				if name != mode && !j.DeepEqual(objectValue(after.Get("compositions")).Get(name), objectValue(original.Get("compositions")).Get(name)) {
					t.Fatal("proposal changed another composition", name)
				}
			}
		})
	}
}

func TestIdentityReviewRejectionCancellationAndNewerEditsPreserveOriginalWork(t *testing.T) {
	for _, mode := range []string{"reject", "error", "missing", "outdated", "cancel", "unavailable"} {
		t.Run(mode, func(t *testing.T) {
			h := New(t.TempDir(), contextApp(t), "user-1", nil)
			t.Cleanup(h.Close)
			original := identityToolDefinition()
			seedIdentityToolDefinition(t, h, original, 0)
			fields := j.New("callId", "review", "profile", "inner_thought", "agentRunner", mode != "unavailable")
			args := j.New("key", "soul", "modules", j.New("SOUL-INNER.md", "Private draft"), "rationale", "Reason")
			prepared := h.InvokeTool(t.Context(), "user-1", "propose_identity_edit", args, fields)
			if mode == "unavailable" {
				if prepared.Has("error") || objectValue(prepared.Get("result")).Get("ok") != false || objectValue(prepared.Get("next")).Get("effect") != nil {
					t.Fatal("missing runner admitted review", string(j.Encode(prepared)))
				}
				return
			}
			next := objectValue(prepared.Get("next"))
			if objectValue(next.Get("effect")).Get("kind") != "agent" {
				t.Fatal(string(j.Encode(prepared)))
			}
			if mode == "outdated" {
				original = objectValue(j.Clone(original))
				objectValue(original.Get("modules")).Set("SOUL-CORE.md", "New foreground edit")
				seedIdentityToolDefinition(t, h, original, 1)
			}
			verdict := "CONSENSUS: " + mode
			if mode == "missing" {
				verdict = "No verdict"
			}
			if mode == "outdated" || mode == "cancel" {
				verdict = "CONSENSUS: approve"
			}
			ctx := t.Context()
			if mode == "cancel" {
				cancelled, cancel := context.WithCancel(ctx)
				cancel()
				ctx = cancelled
			}
			accepted := h.InvokeTool(ctx, "user-1", "propose_identity_edit", nil, j.New("next", next, "outcome", j.New("result", verdict)))
			result := invokeUntilCompleted(t, h, ctx, "user-1", "propose_identity_edit", nil, j.New("next", accepted.Get("next")))
			if mode == "cancel" {
				if result.Get("code") != "ABORT_ERR" || objectValue(result.Get("next")).Get("effect") != nil {
					t.Fatal("cancelled review could publish", string(j.Encode(result)))
				}
			} else if result.Has("error") || objectValue(result.Get("result")).Get("ok") != false {
				t.Fatal("failed/outdated review became approval", string(j.Encode(result)))
			}
			if mode == "outdated" {
				data := objectValue(objectValue(result.Get("result")).Get("data"))
				if data.Get("decision") != "outdated" || objectValue(objectValue(data.Get("proposed_soul")).Get("modules")).Get("SOUL-INNER.md") != "Private draft" || strings.Contains(string(j.Encode(data)), "My exact core") {
					t.Fatal("outdated result lost scoped draft", string(j.Encode(result)))
				}
			}
			if !j.DeepEqual(readIdentityToolDefinition(t, h), original) {
				t.Fatal("unapproved proposal changed identity", mode)
			}
		})
	}
}

func TestIdentityToolsRejectForeignVoiceEditsAndKeepUSERPrivateBeforeReview(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	original := identityToolDefinition()
	seedIdentityToolDefinition(t, h, original, 0)
	for _, test := range []struct {
		profile string
		edits   *j.Object
	}{
		{"chat", j.New("compositions", j.New("subconscious", []any{"SOUL-CORE.md"}))},
		{"inner_thought", j.New("compositions", j.New("chat", []any{"SOUL-CORE.md"}))},
		{"inner_autonomy", j.New("modules", j.New("SOUL-CORE-SUBCONSCIOUS.md", "Bypass"))},
		{"chat", j.New("modules", j.New("SOUL-CORE-SUBCONSCIOUS.md", "Bypass"))},
		{"inner_thought", j.New("modules", j.New("SOUL-CORE.md", nil))},
		{"inner_thought", j.New("modules", j.New("../SOUL-EVIL.md", "outside"))},
		{"inner_thought", j.New("modules", j.New("SOUL-INNER.md", nil))},
		{"inner_thought", j.New("modules", j.New("SOUL-X.md", j.New("bad", true)))},
		{"inner_thought", j.New("compositions", j.New("autonomy", []any{"SOUL-CORE.md", "SOUL-CORE.md"}))},
		{"chat", j.New("compositions", j.New("chat", []any{"SOUL-CORE-SUBCONSCIOUS.md"}))},
	} {
		args := j.New("key", "soul", "rationale", "Reason").Merge(test.edits)
		reply := h.InvokeTool(t.Context(), "user-1", "propose_identity_edit", args, j.New("callId", uuid(), "profile", test.profile, "agentRunner", true))
		if reply.Get("error") == nil || objectValue(reply.Get("next")).Get("effect") != nil {
			t.Fatal("foreign/invalid proposal reached review", test.profile, string(j.Encode(reply)))
		}
	}
	for _, selection := range []any{[]any{}, []any{"SOUL-MISSING.md"}, []any{"SOUL-CORE-SUBCONSCIOUS.md"}, []any{"SOUL-CORE.md", "SOUL-CORE.md"}, []any{nil}, j.New(), nil} {
		reply := h.InvokeTool(t.Context(), "user-1", "read_identity", j.New("key", "soul", "modules", selection), j.New("callId", uuid(), "profile", "chat"))
		if reply.Get("error") == nil || strings.Contains(string(j.Encode(reply.Get("result"))), "My exact core") {
			t.Fatal("invalid selection returned module content", string(j.Encode(reply)))
		}
	}
	if !j.DeepEqual(readIdentityToolDefinition(t, h), original) {
		t.Fatal("invalid edits mutated identity")
	}
	saved := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "save", "target", "user", "content", "John's document", "expected", 0, "user", "user-1", "callId", "seed-user"))
	if saved.Has("error") {
		t.Fatal(string(j.Encode(saved)))
	}
	read := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_identity", j.New("key", "user"), j.New("callId", "read-user"))
	if read.Has("error") || !j.DeepEqual(read.Get("result"), j.New("ok", true, "text", "Your USER document.", "data", j.New("key", "user", "content", "John's document"))) {
		t.Fatal("USER view contract changed", string(j.Encode(read)))
	}
	for _, name := range []string{"read_identity", "propose_identity_edit"} {
		reply := h.InvokeTool(t.Context(), "user-1", name, j.New("key", "user", "content", "Oops", "rationale", "Reason"), j.New("callId", uuid(), "profile", "inner_autonomy", "agentRunner", true))
		if reply.Has("error") || objectValue(reply.Get("result")).Get("ok") != false || objectValue(reply.Get("next")).Get("effect") != nil {
			t.Fatal("private voice reached USER review/content", string(j.Encode(reply)))
		}
	}
	selected := h.InvokeTool(t.Context(), "user-1", "read_identity", j.New("key", "user", "modules", []any{"SOUL-CORE.md"}), j.New("callId", "invalid-user-selection"))
	if !strings.Contains(stringValue(selected.Get("error")), "modules applies only") {
		t.Fatal("USER accepted SOUL selection", string(j.Encode(selected)))
	}
	foreign := h.InvokeTool(t.Context(), "user-1", "propose_identity_edit", j.New("key", "user-2", "content", "overwrite", "rationale", "Reason"), j.New("callId", "foreign-profile", "agentRunner", true))
	if objectValue(foreign.Get("result")).Get("ok") != false || objectValue(foreign.Get("next")).Get("effect") != nil {
		t.Fatal("proposal targeted another profile", string(j.Encode(foreign)))
	}
	definition := h.toolRegistry(j.New("op", "definition", "name", "spawn_clara_agent", "context", j.New("agentRunner", true, "reasoningLevels", []any{"quick", "deep"})))
	if definition.Has("error") || !j.DeepEqual(objectValue(toolProperties(objectValue(definition.Get("result"))).Get("reasoning_effort")).Get("enum"), []any{"quick", "deep"}) {
		t.Fatal("worker schema lost configured reasoning choices", string(j.Encode(definition)))
	}
}
