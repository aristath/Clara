package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestVoiceConfigurationUsesAuthorizedFocusSavedSettingsAndNativePause(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	// Reconcile explicitly so each transition is observed before the next edit.
	f.h.voiceWake = make(chan struct{}, 1)
	fields := f.chat(t, "user-1", "selected")
	if _, err := f.h.conversationMutation(t.Context(), "user-1", fields.Copy().Merge(j.New("changes", j.New("listening_mode", "always-on"))), "session-update"); err != nil {
		t.Fatal(err)
	}
	saved := f.h.setting("user-1", "save-device", j.New("audioInputDevices", []any{"jabra"}, "wakeWord", j.New("phrase", "Hello Clara", "threshold", .3)))
	if saved.Has("error") {
		t.Fatal(saved)
	}
	f.p.focusVoice("user-1", j.New("op", "set", "clientId", "client", "sessionId", "selected", "mode", "always-on", "paused", true, "sequence", 1))
	target, err := f.h.focusedVoice(t.Context())
	if err != nil || target.Get("mode") != "always-on" {
		t.Fatal(target, err)
	}
	original := f.h.effect
	var configured *j.Object
	f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "audio" && objectValue(args).Get("op") == "voice-configure" {
			configured = objectValue(args).Copy()
		}
		return original(ctx, action, user, args)
	}
	if err := f.h.configureVoice(t.Context(), target); err != nil {
		t.Fatal(err)
	}
	input := objectValue(configured.Get("target"))
	if input.Get("phrase") != "Hello Clara" || input.Get("threshold") != .3 || string(j.Encode(configured.Get("devices"))) != `["jabra"]` || input.Get("expiresAt") != target.Get("expiresAt") {
		t.Fatal("saved listener configuration or lease changed", string(j.Encode(configured)))
	}
	status, err := f.h.voiceStatus(t.Context(), "user-1", "selected", "client")
	if err != nil || status.Get("phase") != "paused" || status.Get("owned") != true {
		t.Fatal(status, err)
	}
	for _, scope := range [][3]string{{"user-2", "", ""}, {"user-1", "other", "client"}, {"user-1", "selected", "other"}} {
		status, err := f.h.voiceStatus(t.Context(), scope[0], scope[1], scope[2])
		if err != nil || status.Get("owned") != false || status.Get("sessionId") != nil {
			t.Fatal("listener status escaped its profile/chat/client", status, err)
		}
	}
	f.h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-2"}, nil })
	if err := f.h.configureVoice(t.Context(), target); err == nil {
		t.Fatal("unknown profile configured a listener")
	}
	request := httptest.NewRequest("POST", "/api/sessions/selected/privacy", bytes.NewReader(j.Encode(j.New("password", "fixture password"))))
	if _, _, err := f.h.conversationPrivacy(request, "user-1", fields, "privacy"); err != nil {
		t.Fatal(err)
	}
	if target, err := f.h.focusedVoice(t.Context()); err != nil || target != nil {
		t.Fatal("locked chat retained an authorized listener target", target, err)
	}
	if err := f.h.configureVoice(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	status, err = f.h.voiceStatus(t.Context(), "user-1", "selected", "client")
	if err != nil || status.Get("phase") != "disabled" {
		t.Fatal("released focus retained capture", status, err)
	}
}

func TestVoiceDeliveryAndHandoffRetainUnknownStorageButDiscardStaleTargets(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	f.h.voiceWake = make(chan struct{}, 1)
	fields := f.chat(t, "user-1", "original")
	if _, err := f.h.conversationMutation(t.Context(), "user-1", fields.Copy().Merge(j.New("changes", j.New("listening_mode", "wake"))), "session-update"); err != nil {
		t.Fatal(err)
	}
	f.p.focusVoice("user-1", j.New("op", "set", "clientId", "client", "sessionId", "original", "mode", "wake", "sequence", 1))
	if _, err := f.h.focusedVoice(t.Context()); err != nil {
		t.Fatal(err)
	}
	delivery := j.New("target", j.New("userId", "user-1", "sessionId", "original", "clientId", "client", "mode", "wake"), "utteranceId", "original", "text", "Keep my words")
	original := f.h.effect
	acknowledged := false
	f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "audioState" {
			return j.New("initialized", true), nil
		}
		if action == "audio" {
			switch objectValue(args).Get("op") {
			case "voice-drain":
				return j.New("result", true), nil
			case "voice-pending-users":
				return j.New("result", []any{"user-1"}), nil
			case "voice-poll":
				return j.New("result", j.New("deliveries", []any{delivery})), nil
			case "voice-ack":
				if user != "user-1" || objectValue(args).Get("utteranceId") != "original" {
					t.Error("delivery acknowledged outside its original identity")
				}
				acknowledged = true
				return j.New("result", true), nil
			}
		}
		return original(ctx, action, user, args)
	}
	dir := filepath.Join(f.h.root, "users/user-1/chats")
	if err := os.Rename(dir, dir+"-held"); err != nil {
		t.Fatal(err)
	}
	if err := f.h.stopAudio(t.Context()); err == nil || acknowledged {
		t.Fatal("unknown storage was treated as a rejected delivery and safe handoff", err, acknowledged)
	}
	if err := os.Rename(dir+"-held", dir); err != nil {
		t.Fatal(err)
	}
	// Explicitly releasing focus is an authoritative rejection, unlike outage.
	f.p.focusVoice("user-1", j.New("op", "set", "clientId", "client", "sessionId", nil, "sequence", 2))
	if err := f.h.stopAudio(t.Context()); err != nil || !acknowledged {
		t.Fatal("stale delivery was retained or redirected", err, acknowledged)
	}
	messages, err := f.h.conversationRead(fields, "messages")
	if err != nil || len(values(messages)) != 0 {
		t.Fatal("stale speech appended to a chat", messages, err)
	}
}

func TestVoiceFocusDrainAllowsRenewalAndReleaseButRejectsNewClaims(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	f.h.voiceWake = make(chan struct{}, 1)
	fields := f.chat(t, "user-1", "selected")
	if _, err := f.h.conversationMutation(t.Context(), "user-1", fields.Copy().Merge(j.New("changes", j.New("listening_mode", "wake"))), "session-update"); err != nil {
		t.Fatal(err)
	}
	f.p.focusVoice("user-1", j.New("op", "set", "clientId", "client", "sessionId", "selected", "mode", "wake", "sequence", 1))
	f.h.executionDraining.Store(true)
	q := j.New("clientId", "client", "sessionId", "selected", "sequence", 2)
	for _, item := range []struct {
		input  *j.Object
		status int
	}{{q, 200}, {q.Copy().Merge(j.New("clientId", "new", "claim", true)), 503}, {q.Copy().Merge(j.New("sessionId", nil, "sequence", 3)), 200}} {
		if w := f.request(t, "POST", "/api/audio/voice/focus", "user-1", item.input); w.Code != item.status {
			t.Fatal(w.Code, w.Body.String())
		} else if item.status == 200 && !bytes.Contains(w.Body.Bytes(), []byte(`"accepted":true`)) {
			t.Fatal("owner transition rejected", w.Body.String(), string(j.Encode(f.p.focusVoice("user-1", j.New("op", "get")))))
		}
	}
	if objectValue(f.p.focusVoice("user-1", j.New("op", "get")).Get("focus")) != nil {
		t.Fatal("draining blocked the owner's release")
	}
}

func TestDeviceSettingsContinueReconciliationAfterNativeSpeechVolumeFailure(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	f.h.voiceWake = make(chan struct{}, 1)
	original := f.h.effect
	var volume any
	applied := false
	f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "audio" && objectValue(args).Get("op") == "speech-volume" {
			volume = objectValue(args).Get("volume")
			return nil, errors.New("controlled device outage")
		}
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" {
			applied = true
			return nil, nil
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if _, err := f.h.callback(ctx, "settingsDeviceApplied", "user-1", j.New("saved", j.New("speechVolume", .4, "mcpServers", []any{}))); err != nil || volume != .4 || !applied || len(f.h.voiceWake) == 0 {
		t.Fatal("one unavailable audio consumer blocked settings reconciliation", volume, applied, err)
	}
}
