package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"strings"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) archiveScope(user string) media.Record {
	return media.Record{"directory": filepath.Join(h.root, "users", user, "breathing-presets"), "sharedDirectory": ""}
}

func (h *Handler) archiveCall(ctx context.Context, user, op string, fields media.Record) (any, error) {
	scope := h.archiveScope(user)
	for key, value := range fields {
		scope[key] = value
	}
	return h.mediaRun(ctx, user, op, scope)
}

func (h *Handler) breathingMedia(ctx context.Context, user string, request *j.Object) (any, error) {
	filename := strings.TrimPrefix(stringValue(request.Get("id")), "breathing:")
	switch request.Get("op") {
	case "list", "get":
		value, err := h.archiveCall(ctx, user, "archive-"+stringValue(request.Get("op")), media.Record{"filename": filename})
		return orderedMedia(value), err
	case "update", "delete":
		op := stringValue(request.Get("op"))
		plan, err := h.archiveCall(ctx, user, "archive-prepare-"+op, media.Record{"filename": filename, "value": plainMedia(request.Get("value"))})
		if err != nil {
			return nil, err
		}
		if orderedMedia(plan) == nil {
			if op == "delete" {
				return false, nil
			}
			return nil, nil
		}
		frame := j.New("domain", "sound-media", "op", op, "user", user, "callId", uuid(), "plan", orderedMedia(plan), "media", h.mediaCheckpoint())
		value, err := h.runRetainedAudioRequest(ctx, user, frame)
		return value, err
	}
	return nil, errors.New("Unknown archived breathing operation")
}

// Archive mutations use the same media owner and pending frames as other local
// writes. The original label bytes or unlink observations survive a lost reply.
func (h *Handler) soundMediaWrite(ctx context.Context, input *j.Object) *j.Object {
	user := stringValue(input.Get("user"))
	next := input.Copy()
	retain := func() error {
		next.Set("media", h.mediaCheckpoint())
		return h.rememberPublicWrite(ctx, user, next, j.New("media", next.Get("media")))
	}
	wait := func(err error) *j.Object {
		reply := j.New("next", next, "delay", 250)
		if err != nil {
			reply.Set("error", err.Error())
		}
		return reply
	}
	if err := h.observeMedia(input.Get("media")); err != nil {
		return wait(err)
	}
	plan, _ := plainMedia(input.Get("plan")).(media.Record)
	if input.Get("op") == "update" {
		value, err := h.archiveCall(ctx, user, "archive-publish-update", media.Record{"plan": plan})
		if err != nil {
			if errors.Is(err, media.ErrMetadataChanged) || errors.Is(err, media.ErrPublicationDeleted) {
				return mediaReply(nil, err)
			}
			return wait(err)
		}
		preset, _ := value.(media.Record)
		return j.New("result", orderedMedia(media.PresetAsset(preset)))
	}
	if input.Get("op") != "delete" {
		return j.New("error", "Unknown archived media mutation")
	}
	filename := stringValue(plan["filename"])
	// Always finish a prepared settings publication, even when its previous reply
	// was lost after the saved preference had already changed.
	if input.Get("settingsReady") != true {
		request := objectValue(input.Get("settings"))
		if request == nil {
			loaded := h.setting(user, "load-user", nil)
			if loaded.Has("error") {
				return wait(errors.New(stringValue(loaded.Get("error"))))
			}
			preferences := objectValue(loaded.Get("result"))
			if preferences.Get("defaultBreathingPreset") == filename {
				request = j.New("op", "save-user", "callId", stringValue(input.Get("callId"))+":settings", "value", preferences.Copy().Merge(j.New("defaultBreathingPreset", "")))
			}
		}
		if request != nil {
			reply := h.privateSettings(user, request)
			if child := objectValue(reply.Get("next")); child != nil {
				next.Set("settings", child)
				if err := retain(); err != nil {
					return wait(err)
				}
				return wait(nil)
			}
			if reply.Has("error") {
				if reply.Get("published") == true {
					next.Set("settings", request.Copy().Merge(j.New("op", "confirm", "kind", objectValue(request.Get("plan")).Get("kind"))))
					if err := retain(); err != nil {
						return wait(err)
					}
					return wait(errors.New(stringValue(reply.Get("error"))))
				}
				if reply.Get("retryable") == true {
					return wait(errors.New(stringValue(reply.Get("error"))))
				}
				// A concurrent edit wins. Re-read it rather than replacing newer settings.
				next.Del("settings")
				if err := retain(); err != nil {
					return wait(err)
				}
				return wait(nil)
			}
		}
		next.Del("settings")
		next.Set("settingsReady", true)
		if err := retain(); err != nil {
			return wait(err)
		}
		return wait(nil)
	}
	if !input.Has("restore") {
		status, err := h.soundQuery(ctx, user, j.New("op", "breathing-status"))
		if err != nil {
			return wait(err)
		}
		next.Set("restore", objectValue(objectValue(status).Get("preset")).Get("filename") == filename)
		if err := retain(); err != nil {
			return wait(err)
		}
		return wait(nil)
	}
	// Target-specific cancellation is repeatable and does not set explicit Stop or
	// cancel foreground speech/sound. Cached preferences cannot resume this file.
	if _, err := h.soundQuery(ctx, user, j.New("op", "archive-stop", "filename", filename)); err != nil {
		return wait(err)
	}
	if _, err := h.archiveCall(ctx, user, "archive-delete", media.Record{"plan": plan}); err != nil {
		if errors.Is(err, media.ErrMetadataChanged) {
			return mediaReply(nil, err)
		}
		return wait(err)
	}
	// Only displaced playback resumes. Deletion remains successful when a device
	// or its remaining default is unavailable; the native owner records that error.
	if input.Get("restore") == true {
		if err := h.applySoundSettings(ctx, user, false, nil); err != nil {
			log.Printf("Failed to restore breathing after media deletion: %v", err)
		}
	}
	return j.New("result", true)
}
