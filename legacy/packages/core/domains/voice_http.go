package domains

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"regexp"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

var voiceClientID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func emptyVoiceStatus() *j.Object {
	return j.New("phase", "disabled", "partial", "", "error", "", "warning", "", "owned", false,
		"sessionId", nil, "clientId", nil, "mode", nil, "utteranceId", nil, "wakeDetected", false)
}

func (h *Handler) voiceStatus(ctx context.Context, user, session, client string) (*j.Object, error) {
	selected, err := h.focusedVoice(ctx)
	if err != nil {
		return nil, err
	}
	if selected != nil && (selected.Get("userId") != user || session != "" && selected.Get("sessionId") != session || client != "" && selected.Get("clientId") != client) {
		return emptyVoiceStatus(), nil
	}
	value, err := h.audioCall(ctx, user, j.New("op", "voice-status", "sessionId", session, "clientId", client))
	status := objectValue(value)
	if err != nil && selected == nil {
		return emptyVoiceStatus(), nil
	}
	if selected == nil && status.Get("sessionId") != nil {
		return emptyVoiceStatus(), nil
	}
	h.voiceMu.Lock()
	configurationError := h.voiceError
	h.voiceMu.Unlock()
	if err != nil {
		configurationError = err.Error()
	}
	if configurationError != "" && selected != nil {
		return emptyVoiceStatus().Merge(j.New("sessionId", selected.Get("sessionId"), "clientId", selected.Get("clientId"), "mode", selected.Get("mode"), "phase", "error", "error", configurationError, "owned", true)), nil
	}
	if status == nil {
		return emptyVoiceStatus(), nil
	}
	for _, key := range []string{"sessionId", "clientId", "mode"} {
		if status.Get("sessionId") != nil && status.Get(key) != selected.Get(key) {
			return emptyVoiceStatus(), nil
		}
	}
	return status, nil
}

func (h *Handler) voiceHTTP(r *http.Request, user string) (int, any, error) {
	if r.Method == "GET" && r.URL.Path == "/api/audio/voice" {
		status, err := h.voiceStatus(r.Context(), user, r.URL.Query().Get("sessionId"), r.URL.Query().Get("clientId"))
		return 200, status, err
	}
	if r.Method == "DELETE" && r.URL.Path == "/api/audio/voice" {
		value, err := h.callback(r.Context(), "voiceFocus", user, j.New("op", "get"))
		if err != nil {
			return 0, nil, err
		}
		focus := objectValue(objectValue(value).Get("focus"))
		if focus.Get("userId") == user {
			frame := j.New("domain", "voice-focus", "user", user, "callId", uuid(), "stop", true, "focus", focus)
			_, err = h.runRetainedAudioRequest(r.Context(), user, frame)
		}
		return 200, j.New("ok", true), err
	}
	if r.Method != "POST" || r.URL.Path != "/api/audio/voice/focus" {
		return notFound()
	}
	input, err := body(r)
	if err != nil {
		return 0, nil, err
	}
	client, ok := input.Get("clientId").(string)
	if !ok || !voiceClientID.MatchString(client) {
		return 0, nil, failure{400, "Invalid voice client ID"}
	}
	mode := "disabled"
	if input.Get("sessionId") != nil {
		id, ok := input.Get("sessionId").(string)
		if !ok || id == "" {
			return 0, nil, failure{404, "Chat not found"}
		}
		value, err := h.conversationRead(j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", id), "get-public")
		if err != nil {
			return 0, nil, err
		}
		if value == nil {
			return 0, nil, failure{404, "Chat not found"}
		}
		mode = stringValue(objectValue(value).Get("listening_mode"))
	} else if !input.Has("sessionId") {
		return 0, nil, failure{404, "Chat not found"}
	}
	for _, field := range []string{"claim", "paused"} {
		if input.Has(field) {
			value, err := h.toolBoolean(input.Get(field), field)
			if err != nil || value == nil {
				return 0, nil, failure{400, field + " must be a boolean"}
			}
			input.Set(field, value)
		}
	}
	sequence := j.Number(input.Get("sequence"))
	if !j.SafeInteger(sequence) || contextNumber(sequence) < 1 {
		return 0, nil, failure{400, "Invalid voice focus sequence"}
	}
	if h.executionDraining.Load() && input.Get("sessionId") != nil {
		value, err := h.callback(r.Context(), "voiceFocus", user, j.New("op", "get"))
		if err != nil {
			return 0, nil, err
		}
		focus := objectValue(objectValue(value).Get("focus"))
		if focus.Get("userId") != user || focus.Get("clientId") != client || focus.Get("sessionId") != input.Get("sessionId") || input.Get("claim") == true {
			return 0, nil, failure{503, "Voice admission is paused while accepted work drains"}
		}
	}
	input.Merge(j.New("sequence", sequence, "mode", mode, "op", "set", "createdAt", float64(time.Now().UnixMilli())))
	frame := j.New("domain", "voice-focus", "user", user, "callId", uuid(), "request", input)
	value, err := h.runRetainedAudioRequest(r.Context(), user, frame)
	return 200, value, err
}

func (h *Handler) voiceFocusApplication(ctx context.Context, input *j.Object) *j.Object {
	h.voiceFocusMu.Lock()
	defer h.voiceFocusMu.Unlock()
	user := stringValue(input.Get("user"))
	next := input.Copy()
	wait := func(err error) *j.Object {
		return j.New("next", next, "delay", 250, "error", err.Error())
	}
	q := objectValue(input.Get("request"))
	if input.Get("stop") == true {
		focus := objectValue(input.Get("focus"))
		q = j.New("op", "set", "clientId", focus.Get("clientId"), "sessionId", nil, "expectedSequence", focus.Get("sequence"))
		if input.Get("disabled") != true {
			fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", focus.Get("sessionId"), "changes", j.New("listening_mode", "disabled"), "foreground", true)
			_, err := h.conversationMutation(ctx, user, fields, "session-update")
			var problem failure
			if err != nil && (!errors.As(err, &problem) || problem.status != 423 && problem.status != 404) {
				return wait(err)
			}
			next.Set("disabled", true)
			if err := h.rememberPublicWrite(ctx, user, next); err != nil {
				return wait(err)
			}
		}
	}
	accepted := input.Get("accepted")
	if accepted == nil {
		value, err := h.callback(ctx, "voiceFocus", user, q.Copy().Merge(j.New("callId", input.Get("callId"))))
		if err != nil {
			return wait(err)
		}
		accepted = objectValue(value).Get("accepted")
		next.Set("accepted", accepted)
		if err := h.rememberPublicWrite(ctx, user, next); err != nil {
			return wait(err)
		}
	}
	if accepted == true && q.Get("claim") == true && q.Get("sessionId") != nil {
		current, err := h.callback(ctx, "voiceFocus", user, j.New("op", "get"))
		if err != nil {
			return wait(err)
		}
		focus := objectValue(objectValue(current).Get("focus"))
		if focus.Get("userId") != user || focus.Get("clientId") != q.Get("clientId") || focus.Get("sequence") != q.Get("sequence") {
			h.wakeVoiceListener()
			return j.New("result", j.New("accepted", true))
		}
		fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", q.Get("sessionId"), "changes", j.New("listening_mode", q.Get("mode")), "foreground", true)
		if _, err := h.conversationMutation(ctx, user, fields, "session-update"); err != nil {
			return wait(err)
		}
	}
	h.wakeVoiceListener()
	return j.New("result", j.New("accepted", accepted))
}
