package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"time"

	auth "github.com/aristath/go-auth"
	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The existing native execution lifetime owns the shared host audio runtime.
// Remaining device callers use this data-only endpoint; they cannot start a
// competing worker or replay an uncertain request through Node.
func (p *ExecutionProvider) audioRequest(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	q := input.Copy().Merge(j.New("userId", user))
	if objectValue(q.Get("config")) == nil && q.Get("op") != "cancel" {
		return nil, errors.New("Audio runtime configuration is unavailable")
	}
	if !truthy(q.Get("requestId")) {
		q.Set("requestId", uuid())
	}
	// Cancellation is scoped to the authenticated profile, even on the private
	// transport used by the remaining device adapters.
	q.Set("requestId", user+"\x00"+stringValue(q.Get("requestId")))
	p.calls.mu.Lock()
	stopping := p.calls.closed
	p.calls.mu.Unlock()
	if stopping && (containsString([]string{"capture", "reserve-playback", "breathing-start"}, stringValue(q.Get("op"))) || q.Get("op") == "voice-configure" && q.Get("target") != nil) {
		return nil, errors.New("Audio admission is stopped")
	}
	accepted := p.audio.Accept(j.Encode(j.New("id", uuid(), "request", q)))
	stop := context.AfterFunc(ctx, func() {
		p.audio.Accept(j.Encode(j.New("request", j.New("op", "cancel", "requestId", q.Get("requestId")))))()
	})
	defer stop()
	decoded, err := j.Decode(accepted())
	if err != nil {
		return nil, err
	}
	reply := objectValue(objectValue(objectValue(decoded).Get("reply")).Get("value"))
	if reply == nil {
		return nil, errors.New("Native audio returned no result")
	}
	if q.Get("op") == "state" {
		objectValue(reply.Get("result")).Set("streams", p.audio.ActiveStreams())
	}
	return reply, nil
}

func (p *ExecutionProvider) audioValue(ctx context.Context, user string, config, request *j.Object) (*j.Object, error) {
	return p.audioRequest(ctx, user, request.Copy().Merge(j.New("config", config)))
}

func audioOutcome(reply *j.Object, err error) *j.Object {
	if err != nil {
		return physicalFailure(err)
	}
	if reply.Has("error") {
		return j.New("failure", reply.Without("result", "error").Merge(j.New("message", reply.Get("error"), "storage", false, "outcomeUnknown", false)))
	}
	return j.New("value", reply.Get("result"))
}

func speechPlaybackInput(speech, controls *j.Object) *j.Object {
	return toolSpeechSettings(speech).Merge(j.New("input", speech.Get("text"))).Merge(controls)
}

func (p *ExecutionProvider) audioEffect(ctx context.Context, effect *j.Object, call *physicalCall) *j.Object {
	config := objectValue(effect.Get("config"))
	switch effect.Get("kind") {
	case "audio-request":
		return audioOutcome(p.audioValue(ctx, call.user, config, objectValue(effect.Get("request"))))
	case "speech-prepare":
		return audioOutcome(p.audioValue(ctx, call.user, config, j.New("op", "prepare-speech", "input", effect.Get("input"))))
	case "speech-playback":
		settings := objectValue(effect.Get("settings"))
		volume := settings.Get("speechVolume")
		if volume == nil {
			volume = float64(1)
		}
		request := j.New("op", "play-speech", "captureId", call.id, "devices", settings.Get("audioOutputDevices"), "volume", volume,
			"input", speechPlaybackInput(objectValue(effect.Get("speech")), objectValue(effect.Get("controls"))))
		reply := p.playAudio(ctx, call.user, config, request)
		if reply.Has("value") {
			reply.Set("value", objectValue(reply.Get("value")).Get("metadata"))
		}
		return reply
	case "audio-playback":
		settings := objectValue(effect.Get("settings"))
		volume := settings.Get("speechVolume")
		if volume == nil {
			volume = float64(1)
		}
		request := objectValue(effect.Get("request")).Copy()
		if !request.Has("devices") {
			request.Set("devices", settings.Get("audioOutputDevices"))
		}
		request.Merge(j.New("volume", volume, "captureId", call.id))
		return p.playAudio(ctx, call.user, config, request)
	case "audio-capture":
		return p.captureAudio(ctx, effect, call)
	}
	return physicalFailure(errors.New("Unknown native audio effect"))
}

// Reserve before coordinating breathing. Physical completion clears playback
// before the pause refresh, so the existing background owner can resume safely.
func (p *ExecutionProvider) playAudio(ctx context.Context, user string, config, request *j.Object) *j.Object {
	id := request.Get("captureId")
	reply, err := p.audioValue(ctx, user, config, j.New("op", "reserve-playback", "captureId", id))
	if err != nil || reply.Has("error") {
		return audioOutcome(reply, err)
	}
	started := false
	release := func() {
		_, _ = p.audioValue(context.Background(), user, config, j.New("op", "release-playback", "captureId", id))
	}
	defer func() {
		if !started {
			release()
		}
		_, _ = p.audioValue(context.Background(), user, config, j.New("op", "breathing-pause"))
		p.notifyBreathing(user, false)
		if started {
			release()
		}
	}()
	p.notifyBreathing(user, true)
	reply, err = p.audioValue(ctx, user, config, j.New("op", "breathing-pause"))
	if err != nil || reply.Has("error") {
		return audioOutcome(reply, err)
	}
	started = true
	return audioOutcome(p.audioValue(ctx, user, config, request))
}

// M5.6 still owns default/temporary breathing choices. This data-only notice
// keeps that actual consumer informed; native playback and pause/resume never
// depend on a working Node application or transfer PCM through it.
func (p *ExecutionProvider) notifyBreathing(user string, playing bool) {
	if p.effect != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, _ = p.effect(ctx, "audioPlaybackChanged", user, j.New("playing", playing))
	}
}

func (p *ExecutionProvider) captureAudio(ctx context.Context, effect *j.Object, call *physicalCall) *j.Object {
	config, settings := objectValue(effect.Get("config")), objectValue(effect.Get("settings"))
	device := effect.Get("device")
	if device == nil {
		inputs := values(settings.Get("audioInputDevices"))
		device = ""
		if len(inputs) > 0 {
			device = inputs[0]
		}
	}
	request := j.New("op", "capture", "captureId", call.id, "device", device, "seconds", effect.Get("seconds"),
		"recognize", effect.Get("options") != nil, "options", effect.Get("options"))
	reply, err := p.audioValue(ctx, call.user, config, request)
	if err != nil {
		return physicalFailure(err)
	}
	captured := objectValue(reply.Get("result"))
	if captured.Get("path") == nil {
		_, _ = p.audioValue(context.Background(), call.user, config, j.New("op", "cancel-capture", "captureId", call.id))
		return audioOutcome(reply, nil)
	}
	// Preserve the original capture and stable publication identity while Core
	// is absent or storage repairs. Cancellation never causes another recording.
	publication := j.New("id", fmt.Sprintf("%x", sha256.Sum256([]byte(call.user+"\x00"+call.id))), "path", captured.Get("path"), "now", float64(time.Now().UnixMilli()))
	cleanup := func() error {
		reply, err := p.audioValue(context.Background(), call.user, config, j.New("op", "discard-capture", "captureId", call.id))
		if err == nil && reply.Has("error") {
			err = errors.New(stringValue(reply.Get("error")))
		}
		return err
	}
	var asset any
	for {
		if p.effect == nil {
			return physicalFailure(&conversations.JobOutcomeUnknown{Err: errors.New("Captured audio is retained; media publication is unavailable")})
		}
		asset, err = p.effect(context.Background(), "audioPublication", call.user, publication)
		if errors.Is(err, media.ErrPublicationDeleted) {
			call.retain(cleanup)
			return physicalFailure(err)
		}
		if err == nil {
			break
		}
		time.Sleep(time.Second)
	}
	_, _ = p.audioValue(context.Background(), call.user, config, j.New("op", "confirm-capture", "captureId", call.id))
	result := captured.Without("id", "path").Merge(j.New("asset", asset, "transcript", nil, "error", nil))
	if effect.Get("options") != nil {
		transcript, failure := p.audioValue(ctx, call.user, config, j.New("op", "finish-recognition", "captureId", call.id))
		if failure != nil {
			result.Set("error", failure.Error())
		} else if transcript.Has("error") {
			result.Set("error", transcript.Get("error"))
		} else {
			result.Set("transcript", transcript.Get("result"))
		}
	}
	// Retain cleanup alongside the accepted result until its canonical consumer
	// acknowledges it. A failed cleanup retries without repeating capture.
	call.retain(cleanup)
	return j.New("value", result)
}

// StreamAudio uses the same host runtime as capture and playback. Browser
// disconnect cancels only this generation, which is never automatically replayed.
func (p *ExecutionProvider) StreamAudio(w http.ResponseWriter, r *http.Request, user string, input *j.Object) {
	if _, err := auth.RequireUserID(user, "user id"); err != nil {
		jsonResponse(w, 400, j.New("error", err.Error()))
		return
	}
	p.calls.mu.Lock()
	stopping := p.calls.closed
	p.calls.mu.Unlock()
	if stopping {
		jsonResponse(w, 503, j.New("error", "Audio admission is stopped"))
		return
	}
	if objectValue(input.Get("config")) == nil {
		jsonResponse(w, 503, j.New("error", "Audio runtime configuration is unavailable"))
		return
	}
	format := stringValue(input.Get("format"))
	if format != "ogg" && format != "ndjson" {
		jsonResponse(w, 400, j.New("error", "Unknown audio stream format"))
		return
	}
	contentType := "application/x-ndjson"
	if format == "ogg" {
		contentType = "audio/ogg"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	_ = http.NewResponseController(w).Flush()
	_, err := p.audio.Stream(r.Context(), input.Copy().Merge(j.New("userId", user)), format, flushedMediaWriter{w})
	if err != nil && format == "ndjson" && r.Context().Err() == nil {
		_, _ = w.Write(append(j.Encode(j.New("type", "error", "error", err.Error())), '\n'))
	} else if err != nil && r.Context().Err() == nil {
		// A binary stream has no terminal error frame. Abort this HTTP stream
		// rather than turn truncated audio into an apparently complete response.
		panic(http.ErrAbortHandler)
	}
}
