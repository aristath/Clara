package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestIdentityReferenceOutcomeRetainsExactOutputAndBoundedFailureAcrossOwnerLoss(t *testing.T) {
	for _, failed := range []bool{false, true} {
		t.Run(j.String(failed), func(t *testing.T) {
			h := New(t.TempDir(), contextApp(t), "user-1", nil)
			t.Cleanup(h.Close)
			first := h.InvokeTool(t.Context(), "user-1", "select_identity_references", j.New("prompt", "Original reference request"), j.New("callId", "references"))
			effect := objectValue(objectValue(first.Get("next")).Get("effect"))
			params := objectValue(effect.Get("params"))
			if first.Has("error") || effect.Get("kind") != "subconscious-completion" || params.Get("max_tokens") != float64(512) || params.Get("temperature") != float64(0) || objectValue(params.Get("chat_template_kwargs")).Get("enable_thinking") != false || objectValue(effect.Get("options")).Get("maxRetries") != float64(0) {
				t.Fatal("reference inference controls changed", string(j.Encode(first)))
			}
			outcome := j.New("result", j.New("completion", j.New("model", "selected", "choices", []any{j.New("message", j.New("content", " Original references 🌿 ", "reasoning_content", "Retained reasoning"), "finish_reason", "length")}), "elapsed_ms", 25.5))
			failureBody := "x" + strings.Repeat("🐶", 260)
			if failed {
				outcome = j.New("error", "Controlled provider error", "status", 429, "body", failureBody)
			}
			h.Close()
			replacement := New(h.root, h.appRoot, "user-1", nil)
			t.Cleanup(replacement.Close)
			accepted := replacement.InvokeTool(t.Context(), "user-1", "select_identity_references", j.New("prompt", "Changed request"), j.New("next", first.Get("next"), "outcome", outcome))
			if failed {
				units := j.CodeUnits(failureBody)
				if accepted.Get("error") != "subconscious model router HTTP 429: "+j.FromUnits(units[:500]) {
					t.Fatal("provider diagnostic lost UTF16 bound", string(j.Encode(accepted)))
				}
			} else if !j.DeepEqual(accepted.Get("result"), j.New("ok", true, "text", "Identity reference selection completed.", "data", j.New("model", "selected", "output", " Original references 🌿 ", "reasoning", "Retained reasoning", "finish_reason", "length", "elapsed_ms", 25.5))) {
				t.Fatal("reference outcome changed", string(j.Encode(accepted)))
			}
			replay := replacement.InvokeTool(t.Context(), "user-1", "select_identity_references", j.New(), j.New("next", accepted.Get("next")))
			if replay.Get("error") != accepted.Get("error") || !j.DeepEqual(replay.Get("result"), accepted.Get("result")) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("reference outcome was repeated", string(j.Encode(replay)))
			}
		})
	}
}

func TestCapturedAudioOutcomeKeepsRecordingAfterRecognitionFailureAndOwnerLoss(t *testing.T) {
	for _, failed := range []bool{false, true} {
		t.Run(j.String(failed), func(t *testing.T) {
			h := New(t.TempDir(), contextApp(t), "user-1", nil)
			t.Cleanup(h.Close)
			first := h.InvokeTool(t.Context(), "user-1", "listen_to_speech", j.New("duration_seconds", "0.5", "language", " auto ", "context", "Exact recognition context"), j.New("callId", "capture"))
			effect := objectValue(objectValue(first.Get("next")).Get("effect"))
			if first.Has("error") || effect.Get("kind") != "audio-capture" || effect.Get("seconds") != float64(.5) || !j.DeepEqual(effect.Get("options"), j.New("context", "Exact recognition context")) {
				t.Fatal("capture input changed", string(j.Encode(first)))
			}
			raw := j.New("asset", j.New("id", "saved-recording"), "microphone", "Controlled microphone", "transcript", j.New("transcript", "Exact saved words", "language", "English"))
			if failed {
				raw.Set("transcript", nil)
				raw.Set("error", "Controlled recognition failure")
			}
			accepted := h.InvokeTool(t.Context(), "user-1", "listen_to_speech", nil, j.New("next", first.Get("next"), "outcome", j.New("result", raw)))
			if objectValue(accepted.Get("next")).Get("stage") != "audio-result" {
				t.Fatal("capture result not retained before formatting", string(j.Encode(accepted)))
			}
			h.Close()
			replacement := New(h.root, h.appRoot, "user-1", nil)
			t.Cleanup(replacement.Close)
			finished := invokeUntilCompleted(t, replacement, t.Context(), "user-1", "listen_to_speech", j.New("duration_seconds", 60), j.New("next", accepted.Get("next")))
			result := objectValue(finished.Get("result"))
			data := objectValue(result.Get("data"))
			if finished.Has("error") || result.Get("ok") != true || data.Get("asset_id") != "saved-recording" {
				t.Fatal("recording lost after owner replacement", string(j.Encode(finished)))
			}
			if failed {
				if !strings.Contains(stringValue(result.Get("text")), "Do not record again automatically") || data.Get("transcriptionStatus") != "error" {
					t.Fatal("recognition failure discarded recoverable recording")
				}
			} else if result.Get("text") != "Exact saved words" {
				t.Fatal("saved transcript changed")
			}
			replay := replacement.InvokeTool(t.Context(), "user-1", "listen_to_speech", nil, j.New("next", finished.Get("next")))
			if !j.DeepEqual(replay.Get("result"), result) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("accepted capture was requested again")
			}
		})
	}
}

func TestPlaybookToolRawOutputWaitsForOriginalAssetAndKeepsFinalContract(t *testing.T) {
	for _, name := range []string{"run_playbook", "read_playbook_run"} {
		t.Run(name, func(t *testing.T) {
			observe := nativeTestObservations()
			effect := func(_ context.Context, action, _ string, input any) (any, error) {
				if action != "domainObservations" {
					t.Fatal("playbook outcome started another effect", action)
				}
				return observe(input), nil
			}
			h := New(t.TempDir(), contextApp(t), "user-1", effect)
			t.Cleanup(h.Close)
			directory := filepath.Join(h.root, "users/user-1/assets")
			if _, err := h.media.Publish(directory, strings.NewReader("accepted image"), media.Record{"id": "accepted-image", "filename": "Accepted.png", "mimeType": "image/png", "source": "tool"}, 1700000000000); err != nil {
				t.Fatal(err)
			}
			if _, err := h.mediaRun(t.Context(), "user-1", "asset-list", media.Record{"limit": 100}); err != nil {
				t.Fatal(err)
			}
			args := j.New("playbook_id", "generate-clara-image")
			if name == "read_playbook_run" {
				args = j.New("run_id", "existing-run")
			}
			first := invokeUntilCompleted(t, h, t.Context(), "user-1", name, args, j.New("callId", "playbook-outcome"))
			kind := "playbook-run"
			if name == "read_playbook_run" {
				kind = "playbook-read"
			}
			if first.Has("error") || objectValue(objectValue(first.Get("next")).Get("effect")).Get("kind") != kind {
				t.Fatal(string(j.Encode(first)))
			}
			attachments := []any{j.New("assetId", "accepted-image")}
			raw := j.New("run", j.New("id", "existing-run", "playbookId", "generate-clara-image", "title", "Accepted workflow", "status", "succeeded", "currentStepId", nil), "output", j.New("stepId", "final", "label", "Final step", "output", string(j.Encode(j.New("type", "playbook-result", "result", j.New("ok", true, "text", "Saved result", "attachments", attachments, "data", j.New("marker", 1)))))), "waitedMs", 1500)
			accepted := h.InvokeTool(t.Context(), "user-1", name, nil, j.New("next", first.Get("next"), "outcome", j.New("result", raw)))
			if objectValue(accepted.Get("next")).Get("stage") != "playbook-tool-result" || !j.DeepEqual(objectValue(accepted.Get("next")).Get("playbookRaw"), raw) {
				t.Fatal("raw playbook output not retained")
			}
			if err := os.Rename(directory, directory+".held"); err != nil {
				t.Fatal(err)
			}
			h.Close()
			replacement := New(h.root, h.appRoot, "user-1", effect)
			t.Cleanup(replacement.Close)
			if err := replacement.restoreObservations(t.Context()); err != nil {
				t.Fatal(err)
			}
			waiting := replacement.InvokeTool(t.Context(), "user-1", name, nil, j.New("callId", "playbook-outcome"))
			frame := objectValue(waiting.Get("next"))
			if waiting.Get("error") == nil || frame.Get("stage") != "playbook-tool-result" || frame.Get("effect") != nil || !j.DeepEqual(frame.Get("playbookRaw"), raw) {
				t.Fatal("asset outage discarded output or repeated playbook", string(j.Encode(waiting)))
			}
			if err := os.Rename(directory+".held", directory); err != nil {
				t.Fatal(err)
			}
			finished := invokeUntilCompleted(t, replacement, t.Context(), "user-1", name, j.New(), j.New("callId", "playbook-outcome"))
			result := objectValue(finished.Get("result"))
			data := objectValue(result.Get("data"))
			if finished.Has("error") || result.Get("ok") != true || !j.DeepEqual(result.Get("attachments"), attachments) || data.Get("runId") != "existing-run" || data.Get("final") != true || data.Get("waitedSeconds") != float64(2) || !j.DeepEqual(data.Get("output"), j.New("marker", 1)) {
				t.Fatal("playbook completion contract changed", string(j.Encode(finished)))
			}
		})
	}
}

func TestReaderAcceptedPageCannotMoveANewerCanonicalBookmarkAfterOwnerLoss(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users/user-1/chats")
	fields := j.New("directory", directory, "sessionId", "reader", "userId", "user-1", "name", "Reader", "now", 1000)
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	ids := []any{}
	for _, text := range []string{"The first original message.", "The second original message."} {
		row, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", text, "requestId", text)))
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, objectValue(objectValue(row).Get("value")).Get("id"))
	}
	first := invokeUntilCompleted(t, h, t.Context(), "user-1", "next_chat_message", j.New(), j.New("callId", "first-page", "sessionId", "reader", "invocationId", "reader-first"))
	second := invokeUntilCompleted(t, h, t.Context(), "user-1", "next_chat_message", j.New(), j.New("callId", "second-page", "sessionId", "reader", "invocationId", "reader-second"))
	if first.Has("error") || second.Has("error") || objectValue(objectValue(first.Get("result")).Get("data")).Get("message_id") != ids[0] || objectValue(objectValue(second.Get("result")).Get("data")).Get("message_id") != ids[1] {
		t.Fatal("reader did not select original ordered messages", ids, string(j.Encode(first)), string(j.Encode(second)))
	}
	path, err := conversations.Path(directory, "reader")
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", nil)
	t.Cleanup(replacement.Close)
	replay := replacement.InvokeTool(t.Context(), "user-1", "next_chat_message", j.New("session_id", "missing"), j.New("next", first.Get("next")))
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(before) || !j.DeepEqual(replay.Get("result"), first.Get("result")) {
		t.Fatal("old reader receipt moved a newer bookmark", string(j.Encode(replay)), err)
	}
}
