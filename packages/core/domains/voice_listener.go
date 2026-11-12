package domains

import (
	"context"
	"errors"
	"path/filepath"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) voiceChat(user, session string) (*j.Object, error) {
	fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", session)
	value, err := h.conversationRead(fields, "store-session")
	if err != nil {
		return nil, err
	}
	chat := objectValue(value)
	if chat == nil || truthy(chat.Get("archived_at")) {
		return nil, failure{404, "The selected voice chat is missing or archived. Select another chat and enable listening in its chat settings."}
	}
	if err := h.conversationUnlocked(fields, chat); err != nil {
		return nil, err
	}
	value, err = h.conversationRead(fields, "get-public")
	return objectValue(value), err
}

func (h *Handler) focusedVoice(ctx context.Context) (*j.Object, error) {
	value, err := h.callback(ctx, "voiceFocus", h.defaultUser, j.New("op", "get"))
	if err != nil {
		return nil, err
	}
	focus := objectValue(objectValue(value).Get("focus"))
	if focus == nil {
		return nil, nil
	}
	user := stringValue(focus.Get("userId"))
	chat, err := h.voiceChat(user, stringValue(focus.Get("sessionId")))
	var problem failure
	if errors.As(err, &problem) && (problem.status == 404 || problem.status == 423) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	mode := chat.Get("listening_mode")
	if mode != "wake" && mode != "always-on" {
		return nil, nil
	}
	return focus.Copy().Merge(j.New("mode", mode)), nil
}

func (h *Handler) configureVoice(ctx context.Context, target *j.Object) error {
	h.voiceConfigureMu.Lock()
	defer h.voiceConfigureMu.Unlock()
	if h.audioQuiescing.Load() {
		return nil
	}
	if target == nil {
		_, err := h.audioCall(ctx, h.defaultUser, j.New("op", "voice-configure", "target", nil))
		return err
	}
	user := stringValue(target.Get("userId"))
	users, err := h.thinkingUsers(ctx)
	if err != nil {
		return err
	}
	if !containsString(users, user) {
		return errors.New("Open a chat and enable listening in its chat settings")
	}
	loaded := h.privateSettings(user, j.New("op", "load-device"))
	if loaded.Has("error") {
		return errors.New(stringValue(loaded.Get("error")))
	}
	settings := objectValue(loaded.Get("result"))
	wake := objectValue(settings.Get("wakeWord"))
	phrase, threshold := wake.Get("phrase"), wake.Get("threshold")
	if phrase == nil {
		phrase = "Clara"
	}
	if threshold == nil {
		threshold = float64(0.1)
	}
	_, err = h.audioCall(ctx, user, j.New("op", "voice-configure", "target", target.Copy().Merge(j.New("phrase", phrase, "threshold", threshold)), "devices", settings.Get("audioInputDevices")))
	return err
}

func (h *Handler) StartAudio() {
	h.serviceStartMu.Lock()
	defer h.serviceStartMu.Unlock()
	if h.servicesStopped.Load() || h.done.Err() != nil {
		return
	}
	h.audioQuiescing.Store(false)
	go h.startSoundSettings()
	h.wakeVoiceListener()
}

func (h *Handler) stopAudio(ctx context.Context) error {
	h.audioQuiescing.Store(true)
	h.voiceConfigureMu.Lock()
	defer h.voiceConfigureMu.Unlock()
	state, err := h.callback(ctx, "audioState", h.defaultUser, nil)
	if err != nil {
		return err
	}
	if objectValue(state).Get("initialized") != true {
		return nil
	}
	if _, err := h.audioCall(ctx, h.defaultUser, j.New("op", "voice-drain")); err != nil {
		return err
	}
	users, err := h.audioCall(ctx, h.defaultUser, j.New("op", "voice-pending-users"))
	if err != nil {
		return err
	}
	for _, user := range values(users) {
		if err := h.pollVoice(ctx, stringValue(user)); err != nil {
			return err
		}
	}
	return nil
}

// The existing host owns the physical loop and its expiring lease. This Core
// supervisor only reconciles current application policy and canonical delivery.
func (h *Handler) voiceLoop(wake <-chan struct{}) {
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	retry := time.NewTicker(5 * time.Second)
	defer retry.Stop()
	tick := ticker.C
	configured := ""
	repair := time.Time{}
	for {
		force := false
		select {
		case <-h.done.Done():
			return // Core replacement detaches; it does not stop physical audio.
		case <-wake:
			force = true
			tick = ticker.C
		case <-retry.C:
			tick = ticker.C
		case <-tick:
		}
		target, err := h.focusedVoice(h.done)
		if err != nil {
			continue
		}
		fingerprint := string(j.Encode(target))
		if !h.audioQuiescing.Load() && (force || fingerprint != configured || time.Now().After(repair)) {
			err = h.configureVoice(h.done, target)
			configured = fingerprint
			h.voiceMu.Lock()
			h.voiceError = ""
			if err != nil {
				h.voiceError = err.Error()
			}
			h.voiceMu.Unlock()
			repair = time.Now().Add(5 * time.Second)
			if err != nil {
				_ = h.configureVoice(h.done, nil)
			}
		}
		pending, err := h.audioCall(h.done, h.defaultUser, j.New("op", "voice-pending-users"))
		if err == nil {
			for _, user := range values(pending) {
				h.pollVoice(h.done, stringValue(user))
			}
			if target == nil && len(values(pending)) == 0 {
				tick = nil
			}
		}
	}
}

func (h *Handler) pollVoice(ctx context.Context, user string) error {
	value, err := h.audioCall(ctx, user, j.New("op", "voice-poll"))
	if err != nil {
		return err
	}
	for _, value := range values(objectValue(value).Get("deliveries")) {
		delivery := objectValue(value)
		current, err := h.focusedVoice(ctx)
		if err != nil {
			return err // Unknown policy is not rejection; keep the delivery for repair.
		}
		target := objectValue(delivery.Get("target"))
		matches := current != nil && current.Get("paused") != true
		for _, key := range []string{"userId", "sessionId", "clientId", "mode"} {
			matches = matches && current.Get(key) == target.Get(key)
		}
		if matches {
			if err := h.acceptVoiceCommand(ctx, user, delivery); err != nil {
				return err
			}
		}
		if _, err := h.audioCall(ctx, user, j.New("op", "voice-ack", "utteranceId", delivery.Get("utteranceId"))); err != nil {
			return err
		}
	}
	return nil
}
