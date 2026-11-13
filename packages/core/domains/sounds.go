package domains

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) soundRequest(ctx context.Context, user string, request *j.Object) (*j.Object, error) {
	value, err := h.callback(ctx, "sounds", user, request.Copy().Merge(j.New("config", j.New("appRoot", h.appRoot))))
	if err != nil {
		return nil, err
	}
	reply := objectValue(value)
	if reply == nil {
		return nil, errors.New("Native sounds returned no result")
	}
	return reply, nil
}

func (h *Handler) soundQuery(ctx context.Context, user string, request *j.Object) (any, error) {
	reply, err := h.soundRequest(ctx, user, request)
	if err != nil {
		return nil, err
	}
	return soundReply(reply)
}

func (h *Handler) configureSoundEffect(user string, effect *j.Object) error {
	config := j.New("appRoot", h.appRoot)
	if effect.Get("method") == "play" {
		var err error
		config, err = h.audioConfig()
		if err != nil {
			return err
		}
		settings := h.setting(user, "load", nil)
		if settings.Has("error") {
			return errors.New(stringValue(settings.Get("error")))
		}
		effect.Set("settings", settings.Get("result"))
	}
	effect.Set("config", config)
	return nil
}

func (h *Handler) applySoundSettings(ctx context.Context, user string, force bool, acceptedAt any) error {
	observedAt := float64(time.Now().UnixMicro())
	config, err := h.audioConfig()
	if err != nil {
		return err
	}
	settings := h.setting(user, "load", nil)
	if settings.Has("error") {
		return errors.New(stringValue(settings.Get("error")))
	}
	_, err = h.callback(ctx, "soundSettings", user, j.New("config", config, "settings", settings.Get("result"), "force", force, "acceptedAt", acceptedAt, "observedAt", observedAt))
	return err
}

func (h *Handler) startSoundSettings() {
	for h.done.Err() == nil && !h.audioQuiescing.Load() {
		if err := h.applySoundSettings(h.done, h.defaultUser, false, nil); err == nil {
			return
		}
		if err := executionPause(h.done, time.Second, nil); err != nil {
			return
		}
	}
}

func soundPath(path string) bool {
	return path == "/api/audio/breathing" || path == "/api/audio/sounds" || strings.HasPrefix(path, "/api/audio/sounds/")
}

var soundPlaybackID = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9-]{0,95}$`)

func (h *Handler) soundHTTP(w http.ResponseWriter, r *http.Request, user string) (int, any, error, bool) {
	path := r.URL.Path
	route := path
	if strings.HasPrefix(path, "/api/audio/sounds/playback/") {
		route = "/api/audio/sounds/playback/[playbackId]"
	}
	switch r.Method + " " + route {
	case "GET /api/audio/sounds":
		value, err := h.soundQuery(r.Context(), user, j.New("op", "load"))
		return 200, value, err, false
	case "POST /api/audio/sounds/validate":
		input, err := body(r)
		if err != nil {
			return 0, nil, err, false
		}
		value, err := h.soundQuery(r.Context(), user, j.New("op", "validate-sequence", "sequence", input.Get("sequence"), "catalog", input.Get("catalog"), "includeDisabled", true))
		return 200, value, err, false
	case "POST /api/audio/sounds/confirm":
		input, err := body(r)
		if err != nil {
			return 0, nil, err, false
		}
		value, err := h.soundQuery(r.Context(), user, j.New("op", "confirm-catalog", "value", input))
		return 200, value, err, false
	case "PUT /api/audio/sounds":
		if h.executionDraining.Load() {
			return 0, nil, failure{503, "Sound catalog admissions are paused while accepted work drains"}, false
		}
		input, err := readBody(r)
		if err != nil {
			return 0, nil, err, false
		}
		value, err := h.saveSoundCatalog(r.Context(), user, input)
		return 200, value, err, false
	case "GET /api/audio/breathing":
		value, err := h.callback(r.Context(), "sounds", user, j.New("op", "breathing-status", "config", j.New("appRoot", h.appRoot)))
		if err != nil {
			return 0, nil, err, false
		}
		status, err := soundReply(objectValue(value))
		return 200, j.New("status", status), err, false
	case "DELETE /api/audio/breathing", "DELETE /api/audio/sounds/playback", "DELETE /api/audio/sounds/playback/[playbackId]":
		method, id := "stop", ""
		if path == "/api/audio/breathing" {
			method = "end-breathing"
		}
		if strings.HasPrefix(path, "/api/audio/sounds/playback/") {
			id = strings.TrimPrefix(path, "/api/audio/sounds/playback/")
			if !soundPlaybackID.MatchString(id) {
				return 0, nil, failure{400, "Invalid sound playback ID"}, false
			}
		}
		_, err := h.runAudioApplication(r.Context(), user, j.New("kind", "sound", "method", method, "playbackId", id))
		return 200, j.New("ok", true), err, false
	case "POST /api/audio/sounds/playback", "POST /api/audio/sounds/playback/[playbackId]", "POST /api/audio/sounds/preview":
		playback := route != "/api/audio/sounds/preview"
		if h.executionDraining.Load() {
			return 0, nil, failure{503, "Audio admission is paused while accepted work drains"}, false
		}
		input, err := body(r)
		if err != nil {
			return 0, nil, err, false
		}
		sequence, ok := input.Get("sequence").(string)
		if !ok {
			return 0, nil, failure{400, "A sound sequence is required"}, false
		}
		if playback && input.Has("duration") {
			if _, ok := input.Get("duration").(string); !ok {
				return 0, nil, failure{400, "Duration must be text"}, false
			}
		}
		method := "preview"
		if playback {
			method = "play"
		}
		effect := j.New("kind", "sound", "method", method, "sequence", sequence, "includeDisabled", true)
		if playback && input.Has("duration") {
			effect.Set("duration", input.Get("duration"))
		}
		var id any
		if playback {
			id = input.Get("playbackId")
		}
		if strings.HasPrefix(path, "/api/audio/sounds/playback/") {
			id = strings.TrimPrefix(path, "/api/audio/sounds/playback/")
			if input.Has("playbackId") && input.Get("playbackId") != id {
				return 0, nil, failure{400, "Sound playback ID does not match"}, false
			}
		}
		if id != nil {
			text, ok := id.(string)
			if !ok || !soundPlaybackID.MatchString(text) {
				return 0, nil, failure{400, "Invalid sound playback ID"}, false
			}
			effect.Set("playbackId", id)
		}
		if input.Has("catalog") {
			catalog, err := h.soundQuery(r.Context(), user, j.New("op", "preview", "value", input.Get("catalog"), "sequence", sequence))
			if err != nil {
				return 0, nil, err, false
			}
			effect.Set("catalog", catalog)
		}
		if playback {
			if !effect.Has("catalog") {
				catalog, err := h.soundQuery(r.Context(), user, j.New("op", "load"))
				if err != nil {
					return 0, nil, err, false
				}
				effect.Set("catalog", catalog)
			}
			validation := j.New("op", "validate-playback", "sequence", sequence, "catalog", effect.Get("catalog"))
			if input.Has("duration") {
				validation.Set("value", input.Get("duration"))
			}
			if _, err := h.soundQuery(r.Context(), user, validation); err != nil {
				return 0, nil, err, false
			}
		}
		value, err := h.runAudioApplication(r.Context(), user, effect)
		if err != nil {
			if !playback {
				return 0, nil, failure{400, err.Error()}, false
			}
			return 0, nil, err, false
		}
		result := objectValue(value)
		if playback {
			result = result.Copy().Merge(j.New("ok", true))
		}
		return 200, result, nil, false
	case "GET /api/audio/sounds/recording":
		id := r.URL.Query().Get("id")
		if id == "" {
			return 0, nil, failure{400, "A recording is required"}, false
		}
		reply, err := h.soundRequest(r.Context(), user, j.New("op", "recording-path", "id", id))
		if err != nil {
			return 0, nil, err, false
		}
		if _, err := soundReply(reply); err != nil {
			return 0, nil, err, false
		}
		library := objectValue(reply.Get("library"))
		identity := storage.DirectoryIdentity{Path: stringValue(library.Get("path")), ID: stringValue(library.Get("id"))}
		root, err := identity.OpenRoot()
		if err != nil {
			return 0, nil, err, false
		}
		defer root.Close()
		file, err := storage.OpenRegularFileInRoot(root, id)
		if err != nil {
			return 0, nil, err, false
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return 0, nil, err, false
		}
		w.Header().Set("Content-Type", "audio/ogg; codecs=opus")
		http.ServeContent(w, r, id, info.ModTime(), file)
		return 0, nil, nil, true
	}
	status, value, err := notFound()
	return status, value, err, false
}

// Catalog publication is an idempotent native write, retained in the existing
// pending continuation before publishing. A flush failure returns useful applied
// status while the same prepared bytes continue through normal orphan recovery.
func (h *Handler) saveSoundCatalog(ctx context.Context, user string, value any) (any, error) {
	lock, _ := h.soundWrites.LoadOrStore(user, &sync.Mutex{})
	lock.(*sync.Mutex).Lock()
	defer lock.(*sync.Mutex).Unlock()
	plan, err := h.soundQuery(ctx, user, j.New("op", "prepare-save", "value", value))
	if err != nil {
		return nil, err
	}
	frame := j.New("domain", "sound-catalog", "user", user, "callId", uuid(), "plan", plan)
	if err := h.rememberPublicWrite(ctx, user, frame); err != nil {
		return nil, err
	}
	id := stringValue(frame.Get("callId"))
	h.pendingMu.Lock()
	call := h.retainWriteLocked(id, stringValue(frame.Get("consumer")), frame)
	h.pendingMu.Unlock()
	reply := h.advanceWrite(id, call, nil)
	if reply.Get("next") != nil {
		h.pendingMu.Lock()
		if !call.orphan {
			call.orphan = true
			go h.finishOrphan(id, call)
		}
		h.pendingMu.Unlock()
		return nil, failure{500, stringValue(reply.Get("error"))}
	}
	if err := h.forgetPublicWrite(h.done, user, id); err != nil {
		return nil, err
	}
	if reply.Has("error") {
		return soundReply(reply)
	}
	return reply.Get("result"), nil
}

func (h *Handler) soundCatalogWrite(ctx context.Context, input *j.Object) *j.Object {
	user := stringValue(input.Get("user"))
	op := "publish"
	if input.Get("applied") == true {
		op = "confirm"
	}
	reply, err := h.soundRequest(ctx, user, j.New("op", op, "plan", input.Get("plan")))
	if err != nil {
		return j.New("next", input.Copy(), "error", err.Error(), "delay", 250)
	}
	if reply.Get("published") == true || !reply.Has("error") {
		if input.Get("applied") != true {
			input = input.Copy().Merge(j.New("applied", true, "catalog", reply.Get("result")))
			if err := h.rememberPublicWrite(ctx, user, input); err != nil {
				return j.New("next", input, "error", err.Error(), "delay", 250)
			}
		}
	}
	if input.Get("applied") == true && input.Get("refreshed") != true {
		if _, err := h.callback(ctx, "soundSettings", user, j.New("refresh", true)); err != nil {
			return j.New("next", input.Copy(), "error", "Sound library was applied; breathing refresh needs repair: "+err.Error(), "delay", 250)
		}
		input = input.Copy().Merge(j.New("refreshed", true))
		if err := h.rememberPublicWrite(ctx, user, input); err != nil {
			return j.New("next", input, "error", err.Error(), "delay", 250)
		}
	}
	if reply.Has("error") {
		if reply.Get("retryable") == true || input.Get("applied") == true {
			message := stringValue(reply.Get("error"))
			if input.Get("applied") == true {
				message = "Sound library was applied, but saving did not finish. Please retry saving."
			}
			return j.New("next", input.Copy(), "error", message, "delay", 250)
		}
		return reply.Without("result")
	}
	return j.New("result", input.Get("catalog"))
}
