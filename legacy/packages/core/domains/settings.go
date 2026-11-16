package domains

import (
	"context"
	"crypto/rand"
	"errors"
	"log"
	"net/http"
	"path/filepath"
	"time"

	settings "github.com/aristath/go-settings"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Native sound reconciliation retries through the existing retained save; other
// callback consumers keep their established recovery and ordering contracts.
type soundSettingsError struct{ error }

func (e soundSettingsError) Unwrap() error { return e.error }

func (h *Handler) setting(user, op string, value any) *j.Object {
	q, err := h.settingInput(user, j.New("op", op, "value", value))
	if err != nil {
		return j.New("error", err.Error())
	}
	return h.settings.Call(q)
}

func (h *Handler) settingInput(user string, input *j.Object) (*j.Object, error) {
	q := input.Copy()
	q.Set("devicePath", filepath.Join(h.root, "shared/settings.json"))
	q.Set("userPath", filepath.Join(h.root, "users", user, "settings.json"))
	q.Set("workspace", filepath.Join(h.root, "users", user))
	op := stringValue(q.Get("op"))
	if op == "save-editor" || op == "validate-device" {
		data, err := storage.ReadFile(filepath.Join(h.appRoot, "data/audio.json"))
		if err != nil {
			return nil, err
		}
		value, err := j.Decode(data)
		if err != nil {
			return nil, err
		}
		config, _ := value.(*j.Object)
		urls, _ := config.Get("streamingBaseURLs").([]any)
		if config.Get("baseURL") == nil || config.Get("model") == nil || len(urls) == 0 {
			return nil, errors.New("Audio config requires baseURL, model and streamingBaseURLs")
		}
		q.Set("microphones", len(urls))
	}
	return q, nil
}

func (h *Handler) callback(ctx context.Context, action, user string, args any) (any, error) {
	var soundError error
	if action == "validateBreathingPreset" {
		prepared, err := h.soundQuery(ctx, user, j.New("op", "prepare-default", "filename", objectValue(args).Get("id")))
		if err != nil {
			return nil, err
		}
		if plan := objectValue(objectValue(prepared).Get("plan")); plan != nil {
			_, err = h.soundQuery(ctx, user, j.New("op", "publish-loop", "plan", plan))
		}
		return nil, err
	}
	if action == "settingsDeviceApplied" || action == "settingsUserApplied" {
		if err := h.applySoundSettings(ctx, user, objectValue(args).Get("force") == true, objectValue(args).Get("acceptedAt")); err != nil {
			soundError = soundSettingsError{err}
		}
		h.wakeThinking()
		if action == "settingsUserApplied" {
			return nil, soundError
		}
	}
	if action == "settingsDeviceApplied" {
		saved := objectValue(objectValue(args).Get("saved"))
		interval := any(float64(settings.DefaultActivityHeartbeatMS))
		if saved.Has("activityHeartbeatMs") {
			interval = saved.Get("activityHeartbeatMs")
		}
		h.configureHeartbeat(interval)
		h.wakeVoiceListener()
		volume := objectValue(objectValue(args).Get("saved")).Get("speechVolume")
		if volume == nil {
			volume = float64(1)
		}
		if _, err := h.audioCall(ctx, user, j.New("op", "speech-volume", "volume", volume)); err != nil {
			log.Printf("Active speech volume needs repair: %v", err)
		}
		mcpError := h.reconcileMCP(ctx, user, saved.Get("mcpServers"))
		return nil, errors.Join(soundError, mcpError)
	}
	if action == "conversationChanges" {
		return nil, h.conversationChanged(ctx, user, objectValue(args))
	}
	if action == "conversationReadChanged" {
		return nil, h.conversationReadChanged(ctx, user, stringValue(objectValue(args).Get("sessionId")))
	}
	if h.effect == nil {
		return nil, failure{503, "Execution Core is temporarily unavailable"}
	}
	// Native publishers discard observation-update replies. Confirm the write
	// without serializing every unrelated invocation; reads keep their contract.
	if q := objectValue(args); action == "domainObservations" && q != nil && len(q.Keys()) > 0 && !q.Has("lookupCall") {
		args = q.Copy().Merge(j.New("ackOnly", true))
	}
	if observation, ok := ctx.Value(executionObservationKey{}).(context.Context); ok {
		watching, cancel := context.WithCancelCause(ctx)
		stop := context.AfterFunc(observation, func() { cancel(context.Cause(observation)) })
		defer stop()
		defer cancel(nil)
		if observation.Err() != nil {
			cancel(context.Cause(observation))
		}
		ctx = watching
	}
	value, err := h.effect(ctx, action, user, args)
	if soundError != nil {
		return value, errors.Join(soundError, err)
	}
	return value, err
}

func (h *Handler) settingsRoute(r *http.Request, user string) (int, any, error) {
	path := r.URL.Path
	if path == "/api/settings/model-templates" {
		return h.modelTemplates(r, user)
	}
	if path == "/api/settings/compaction/models" {
		if r.Method != "GET" {
			return notFound()
		}
		return h.compactionModels(r, user)
	}
	if path == "/api/settings" && r.Method == "GET" {
		reply := h.setting(user, "load", nil)
		if reply.Get("error") != nil {
			return 0, nil, failure{500, "Internal Server Error"}
		}
		return 200, reply.Get("result"), nil
	}
	if path == "/api/settings/device/normalize" && r.Method == "POST" {
		input, err := body(r)
		if err != nil {
			return 0, nil, err
		}
		reply := h.setting(user, "normalize-device", input)
		if reply.Get("error") != nil {
			return 0, nil, failure{400, stringValue(reply.Get("error"))}
		}
		return 200, reply.Get("result"), nil
	}
	if path != "/api/settings/device" && path != "/api/settings/user-preferences" {
		return 404, nil, failure{404, "Not found"}
	}
	if r.Method != "POST" {
		return notFound()
	}
	if path == "/api/settings/device" {
		// Preserve editor ordering through live reconciliation, while reads and
		// unrelated profile writes remain available to those callbacks.
		h.deviceEdits.Lock()
		defer h.deviceEdits.Unlock()
	}
	value, err := readBody(r)
	if err != nil {
		return 0, nil, err
	}
	acceptedAt := float64(time.Now().UnixMicro())
	device := path == "/api/settings/device"
	op, force := "save-editor", false
	if !device {
		validated := h.setting(user, "validate-user", value)
		if validated.Get("error") != nil {
			return 0, nil, failure{500, "Internal Server Error"}
		}
		value = validated.Get("result")
		preferences := value.(*j.Object)
		if preset := stringValue(preferences.Get("defaultBreathingPreset")); preset != "" {
			if _, err := h.callback(r.Context(), "validateBreathingPreset", user, j.New("id", preset)); err != nil {
				return 0, nil, failure{400, err.Error()}
			}
		}
		previous := h.setting(user, "load-user", nil)
		if previous.Get("error") != nil {
			return 0, nil, failure{500, "Internal Server Error"}
		}
		force = preferences.Has("defaultBreathingPreset") && preferences.Get("defaultBreathingPreset") != previous.Get("result").(*j.Object).Get("defaultBreathingPreset")
		op = "save-user"
	}
	q, err := h.settingInput(user, j.New("op", op, "value", value))
	if err != nil {
		return 0, nil, err
	}
	id := rand.Text()
	retained := false
	var pending *j.Object
	reply := h.settings.Save(q, func(plan *j.Object) error {
		pending = j.New("domain", "settings", "op", "publish", "user", user, "callId", id, "plan", plan, "apply", "user", "force", force, "acceptedAt", acceptedAt)
		if device {
			pending.Set("apply", "device")
		}
		err := h.rememberPublicWrite(r.Context(), user, pending)
		retained = retained || err == nil
		return err
	})
	if reply.Get("error") != nil && reply.Get("published") != true {
		if retained {
			_ = h.forgetPublicWrite(r.Context(), user, id)
		}
		return 0, nil, failure{500, "Internal Server Error"}
	}
	// Record ownership is released before callbacks read the published settings.
	action, args := "settingsDeviceApplied", reply.Get("result")
	if !device {
		action, args = "settingsUserApplied", j.New("force", force, "acceptedAt", acceptedAt)
	}
	_, applyError := h.callback(context.WithoutCancel(r.Context()), action, user, args)
	if applyError != nil {
		var soundFailure soundSettingsError
		if retained && errors.As(applyError, &soundFailure) {
			h.pendingMu.Lock()
			call := h.retainWriteLocked(id, stringValue(pending.Get("consumer")), pending)
			if !call.orphan {
				call.orphan = true
				go h.finishOrphan(id, call)
			}
			h.pendingMu.Unlock()
		}
		return 0, nil, applyError
	}
	if retained {
		if err := h.forgetPublicWrite(r.Context(), user, id); err != nil {
			return 0, nil, err
		}
	}
	if reply.Has("error") {
		return 0, nil, failure{500, "Settings were applied, but saving did not finish. Please retry saving."}
	}
	return 200, j.New("ok", true), nil
}
