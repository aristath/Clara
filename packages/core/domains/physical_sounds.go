package domains

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

type soundLoop struct {
	user, id, name string
	message        any
	expires        int64
	timer          *time.Timer
	done           chan struct{}
	finished       sync.Once
}

func (s *soundLoop) finish() {
	if s == nil {
		return
	}
	if s.timer != nil {
		s.timer.Stop()
	}
	s.finished.Do(func() { close(s.done) })
}

type soundPerformance struct {
	user, id string
	cancel   context.CancelFunc
	done     chan struct{}
	after    *soundLoop
}

// This state belongs to the retained physical lifetime, alongside audio. It
// survives Core replacement, including temporary-loop expiry and response waits.
type soundApplication struct {
	mu                              sync.Mutex
	configurations, stopped, errors *j.Object
	loop, interrupted               *soundLoop
	performance                     atomic.Pointer[soundPerformance]
	fallback                        string
	closed                          atomic.Bool
	sharedObserved                  float64
	status                          atomic.Pointer[j.Object]
	active                          atomic.Int64
}

func (s *soundApplication) init() {
	s.configurations, s.stopped, s.errors = j.New(), j.New(), j.New()
	s.publishStatusLocked()
}

// Reads keep the latest application status while serialized configuration waits
// for storage or hardware. The physical playing/error state is still read live.
func (s *soundApplication) publishStatusLocked() {
	view := j.New("errors", j.Clone(s.errors))
	if loop := s.loop; loop != nil {
		view.Set("loop", j.New("user", loop.user, "name", loop.name, "id", loop.id, "expires", float64(loop.expires)))
	}
	s.status.Store(view)
}

func (p *ExecutionProvider) soundRequest(ctx context.Context, user string, q *j.Object) *j.Object {
	config := objectValue(q.Get("config"))
	if !filepath.IsAbs(stringValue(config.Get("appRoot"))) {
		return j.New("error", "Sound application configuration is unavailable", "status", 503)
	}
	if q.Get("op") == "archive-stop" {
		return fileReply(nil, p.stopArchivedSound(ctx, user, stringValue(q.Get("filename")), config))
	}
	if q.Get("op") == "breathing-status" {
		b := &p.sound
		view := b.status.Load()
		var value any = j.New("playing", false, "error", nil)
		if p.audio.Initialized() {
			var err error
			value, err = p.soundAudio(ctx, user, config, j.New("op", "breathing-status"))
			if err != nil {
				return fileReply(nil, err)
			}
		}
		status := objectValue(value).Copy().Merge(j.New("defaultError", objectValue(view.Get("errors")).Get(user), "loop", nil, "playbackId", nil, "expiresAt", nil))
		if loop := objectValue(view.Get("loop")); loop.Get("user") == user {
			status.Merge(j.New("loop", loop.Get("name"), "playbackId", loop.Get("id"), "expiresAt", loop.Get("expires")))
		}
		return j.New("result", status)
	}
	p.sound.active.Add(1)
	defer p.sound.active.Add(-1)
	return p.sounds.Call(ctx, q.Without("config").Merge(j.New("userDir", filepath.Join(filepath.Dir(p.templates), "users", user),
		"libraryRoot", filepath.Join(stringValue(config.Get("appRoot")), "data", "female-sounds"))))
}

func soundReply(reply *j.Object) (any, error) {
	if reply.Has("error") {
		status := int(contextNumber(reply.Get("status")))
		if status == 0 {
			status = 500
		}
		return nil, failure{status, stringValue(reply.Get("error"))}
	}
	return reply.Get("result"), nil
}

func (p *ExecutionProvider) soundAudio(ctx context.Context, user string, config, request *j.Object) (any, error) {
	reply, err := p.audioValue(ctx, user, config, request)
	if err != nil {
		return nil, err
	}
	return soundReply(reply)
}

func (p *ExecutionProvider) soundQuery(ctx context.Context, user string, config, request *j.Object) (any, error) {
	return soundReply(p.soundRequest(ctx, user, request.Copy().Merge(j.New("config", config))))
}

func (p *ExecutionProvider) configureSoundSettings(ctx context.Context, user string, input *j.Object) error {
	p.sound.active.Add(1)
	defer p.sound.active.Add(-1)
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	b := &p.sound
	b.mu.Lock()
	defer b.mu.Unlock()
	defer b.publishStatusLocked()
	if b.closed.Load() {
		return errors.New("Clara's audio is shutting down")
	}
	if input.Get("refresh") == true {
		saved := objectValue(b.configurations.Get(user))
		if saved == nil || !p.audio.Initialized() {
			return nil
		}
		config := objectValue(saved.Get("config"))
		value, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-selection"))
		if err != nil {
			return err
		}
		selected := objectValue(value)
		if selected.Get("isDefault") != true || !strings.HasPrefix(stringValue(objectValue(selected.Get("preset")).Get("filename")), "sfx:") {
			return nil
		}
		filename := stringValue(objectValue(saved.Get("settings")).Get("defaultBreathingPreset"))
		if filename != "" {
			prepared, err := p.soundQuery(ctx, user, config, j.New("op", "prepare-default", "filename", filename))
			if err != nil {
				return err
			}
			value := objectValue(prepared)
			result := objectValue(value.Get("result"))
			if plan := objectValue(value.Get("plan")); plan != nil {
				published, err := p.publishSoundLoop(ctx, user, config, plan)
				if err != nil {
					return err
				}
				result = objectValue(published)
			}
			if selected.Get("path") == result.Get("path") && j.DeepEqual(selected.Get("preset"), result.Get("preset")) && j.DeepEqual(selected.Get("selection"), objectValue(saved.Get("settings")).Get("audioOutputDevices")) {
				return nil
			}
		}
		if _, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-stop")); err != nil {
			return err
		}
		return p.defaultBreathingLocked(ctx, user, 0)
	}
	// Device settings are shared; keep each active profile's saved preference
	// while applying the same newest routing and gain to later default resumes.
	settings := objectValue(input.Get("settings"))
	observed := contextNumber(input.Get("observedAt"))
	if previous := objectValue(b.configurations.Get(user)); contextNumber(previous.Get("observedAt")) > observed {
		return nil
	}
	shared := j.New()
	for _, field := range []string{"audioOutputDevices", "breathingVolume", "speechVolume"} {
		shared.Set(field, settings.Get(field))
	}
	if observed < b.sharedObserved && len(b.configurations.Keys()) > 0 {
		latest := objectValue(b.configurations.Get(b.configurations.Keys()[0]))
		for _, field := range shared.Keys() {
			settings.Set(field, objectValue(latest.Get("settings")).Get(field))
		}
		input = input.Copy().Merge(j.New("settings", settings, "config", latest.Get("config")))
	}
	for _, profile := range b.configurations.Keys() {
		if observed < b.sharedObserved {
			break
		}
		previous := objectValue(b.configurations.Get(profile))
		objectValue(previous.Get("settings")).Merge(shared)
		previous.Set("config", j.Clone(input.Get("config")))
	}
	if observed >= b.sharedObserved {
		b.sharedObserved = observed
	}
	b.configurations.Set(user, j.Clone(input))
	if input.Get("force") == true && contextNumber(input.Get("acceptedAt")) > contextNumber(b.stopped.Get(user)) {
		b.stopped.Del(user)
	}
	volume := settings.Get("breathingVolume")
	if volume == nil {
		volume = float64(0.25)
	}
	var volumeErr error
	if p.audio.Initialized() {
		_, volumeErr = p.soundAudio(ctx, user, objectValue(input.Get("config")), j.New("op", "breathing-volume", "volume", volume))
	}
	err := errors.Join(volumeErr, p.defaultBreathingLocked(ctx, user, 0))
	if err != nil {
		b.errors.Set(user, err.Error())
	}
	return err
}

func (p *ExecutionProvider) defaultBreathingLocked(ctx context.Context, user string, fade float64) (err error) {
	b := &p.sound
	defer func() {
		if err != nil {
			b.errors.Set(user, err.Error())
		}
	}()
	if b.closed.Load() || b.stopped.Has(user) || b.loop != nil {
		return nil
	}
	input := objectValue(b.configurations.Get(user))
	if input == nil {
		return nil
	}
	config, settings := objectValue(input.Get("config")), objectValue(input.Get("settings"))
	filename := stringValue(settings.Get("defaultBreathingPreset"))
	if filename == "" && !p.audio.Initialized() {
		b.errors.Del(user)
		return nil
	}
	available, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-can-configure"))
	if err != nil || available != true {
		return err
	}
	volume := settings.Get("breathingVolume")
	if volume == nil {
		volume = float64(0.25)
	}
	value, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-selection"))
	if err != nil {
		return err
	}
	selected := objectValue(value)
	if filename == "" {
		b.errors.Del(user)
		if selected != nil {
			_, err = p.soundAudio(ctx, user, config, j.New("op", "breathing-stop"))
		}
		return err
	}
	if selected.Get("isDefault") == true && objectValue(selected.Get("preset")).Get("filename") == filename && string(j.Encode(selected.Get("selection"))) == string(j.Encode(settings.Get("audioOutputDevices"))) {
		return nil
	}
	state, err := p.soundAudio(ctx, user, config, j.New("op", "state"))
	if err != nil {
		return err
	}
	if objectValue(state).Get("playback") == true {
		b.fallback = user
		return nil
	}
	value, err = p.soundQuery(ctx, user, config, j.New("op", "prepare-default", "filename", filename))
	if err != nil {
		return err
	}
	prepared := objectValue(value)
	result := objectValue(prepared.Get("result"))
	if plan := objectValue(prepared.Get("plan")); plan != nil {
		value, err = p.publishSoundLoop(ctx, user, config, plan)
		if err != nil {
			return err
		}
		result = objectValue(value)
	}
	state, err = p.soundAudio(ctx, user, config, j.New("op", "state"))
	if err != nil {
		return err
	}
	if objectValue(state).Get("playback") == true {
		b.fallback = user
		return nil
	}
	_, err = p.soundAudio(ctx, user, config, j.New("op", "breathing-start", "preset", result.Get("preset"), "path", result.Get("path"),
		"volume", float64(1), "baseVolume", volume, "devices", settings.Get("audioOutputDevices"), "isDefault", true, "sequence", result.Get("sequence"), "fadeMs", fade))
	if err == nil {
		b.errors.Del(user)
	}
	return err
}

func (p *ExecutionProvider) publishSoundLoop(ctx context.Context, user string, config, plan *j.Object) (any, error) {
	for {
		reply := p.soundRequest(ctx, user, j.New("config", config, "op", "publish-loop", "plan", plan))
		if !reply.Has("error") || reply.Get("published") != true || reply.Get("retryable") != true {
			return soundReply(reply)
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
}

// Foreground playback replaces a temporary loop. Its original response wait is
// released only after foreground completion, when the saved default can resume.
func (p *ExecutionProvider) soundForeground(user string, playing bool) {
	b := &p.sound
	b.mu.Lock()
	defer b.mu.Unlock()
	defer b.publishStatusLocked()
	if b.closed.Load() {
		return
	}
	if playing && b.loop != nil {
		loop := b.loop
		b.loop, b.interrupted, b.fallback = nil, loop, loop.user
		if loop.timer != nil {
			loop.timer.Stop()
		}
		input := objectValue(b.configurations.Get(loop.user))
		if _, err := p.soundAudio(context.Background(), loop.user, objectValue(input.Get("config")), j.New("op", "breathing-stop")); err != nil {
			b.errors.Set(loop.user, err.Error())
		}
	} else if !playing {
		loop, owner := b.interrupted, b.fallback
		b.fallback = ""
		if owner != "" {
			_ = p.defaultBreathingLocked(context.Background(), owner, 0)
		}
		if run := b.performance.Load(); run != nil && loop != nil {
			// A following sound must also wait for this performance to release
			// admission, not only for its audio player to finish.
			run.after = loop
		} else {
			b.interrupted = nil
			loop.finish()
		}
	}
}

func (p *ExecutionProvider) finishSoundLoopLocked(ctx context.Context, loop *soundLoop, fade float64) error {
	b := &p.sound
	if b.loop != loop {
		return nil
	}
	b.loop = nil
	defer loop.finish()
	input := objectValue(b.configurations.Get(loop.user))
	if _, err := p.soundAudio(ctx, loop.user, objectValue(input.Get("config")), j.New("op", "breathing-stop", "fadeMs", fade)); err != nil {
		return err
	}
	b.stopped.Del(loop.user)
	return p.defaultBreathingLocked(ctx, loop.user, fade)
}

func (p *ExecutionProvider) startSoundLoop(ctx context.Context, user string, effect, catalog *j.Object, duration float64) (any, error) {
	b := &p.sound
	b.mu.Lock()
	defer b.mu.Unlock()
	defer b.publishStatusLocked()
	if b.closed.Load() {
		return nil, errors.New("Clara's audio is shutting down")
	}
	config, settings := objectValue(effect.Get("config")), objectValue(effect.Get("settings"))
	if _, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-available")); err != nil {
		return nil, err
	}
	state, err := p.soundAudio(ctx, user, config, j.New("op", "state"))
	if err != nil {
		return nil, err
	}
	if objectValue(state).Get("playback") == true {
		return nil, errors.New("Wait for foreground audio to finish before starting a loop")
	}
	plan, err := p.soundQuery(ctx, user, config, j.New("op", "prepare-loop", "name", effect.Get("sequence"), "catalog", catalog, "includeDisabled", effect.Get("includeDisabled")))
	if err != nil {
		return nil, err
	}
	prepared, err := p.publishSoundLoop(ctx, user, config, objectValue(plan))
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	state, err = p.soundAudio(ctx, user, config, j.New("op", "state"))
	if err != nil {
		return nil, err
	}
	if objectValue(state).Get("playback") == true {
		return nil, errors.New("Audio playback changed while preparing the loop")
	}
	value := objectValue(prepared)
	volume := settings.Get("breathingVolume")
	if volume == nil {
		volume = float64(0.25)
	}
	_, err = p.soundAudio(ctx, user, config, j.New("op", "breathing-start", "preset", value.Get("preset"), "path", value.Get("path"), "volume", float64(1), "baseVolume", volume,
		"devices", settings.Get("audioOutputDevices"), "sequence", true, "isDefault", false))
	if err != nil {
		return nil, err
	}
	state, err = p.soundAudio(ctx, user, config, j.New("op", "state"))
	if err != nil || objectValue(state).Get("playback") == true {
		_, _ = p.soundAudio(context.Background(), user, config, j.New("op", "breathing-stop"))
		b.fallback = user
		if err == nil {
			err = errors.New("Foreground audio replaced the loop during startup")
		}
		return nil, err
	}
	if !b.configurations.Has(user) {
		b.configurations.Set(user, j.New("config", config.Copy(), "settings", settings.Copy()))
	}
	b.stopped.Del(user)
	b.loop.finish()
	id := stringValue(effect.Get("playbackId"))
	if id == "" {
		id = uuid()
	}
	loop := &soundLoop{user: user, id: id, name: stringValue(effect.Get("sequence")), message: effect.Get("messageId"), expires: time.Now().UnixMilli() + int64(duration), done: make(chan struct{})}
	b.loop = loop
	loop.timer = time.AfterFunc(time.Duration(duration)*time.Millisecond, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		defer b.publishStatusLocked()
		if err := p.finishSoundLoopLocked(context.Background(), loop, 300); err != nil {
			b.errors.Set(user, err.Error())
		}
	})
	return j.New("looping", true, "name", loop.name, "durationSeconds", duration/1000, "playbackId", loop.id), nil
}

func (p *ExecutionProvider) stopSound(ctx context.Context, user, id string, breathing bool, config *j.Object) error {
	b := &p.sound
	run := b.performance.Load()
	if !breathing && run != nil && run.user == user && (id == "" || run.id == id) {
		run.cancel()
	} else {
		run = nil
	}
	if run != nil {
		select {
		case <-run.done:
		case <-ctx.Done():
			return context.Cause(ctx)
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	defer b.publishStatusLocked()
	if breathing {
		initialized := p.audio.Initialized()
		if initialized {
			if _, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-available")); err != nil {
				return err
			}
		}
		b.stopped.Set(user, float64(time.Now().UnixMicro()))
		loop := b.loop
		if loop != nil && loop.user == user {
			b.loop = nil
			defer loop.finish()
		}
		if !initialized {
			return nil
		}
		_, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-stop"))
		return err
	}
	if loop := b.loop; loop != nil && loop.user == user && (id == "" || id == loop.id) {
		return p.finishSoundLoopLocked(ctx, loop, 0)
	}
	return nil
}

func (p *ExecutionProvider) stopArchivedSound(ctx context.Context, user, filename string, config *j.Object) error {
	b := &p.sound
	b.mu.Lock()
	defer b.mu.Unlock()
	defer b.publishStatusLocked()
	if saved := objectValue(b.configurations.Get(user)); objectValue(saved.Get("settings")).Get("defaultBreathingPreset") == filename {
		saved = saved.Copy()
		saved.Set("settings", objectValue(saved.Get("settings")).Copy().Merge(j.New("defaultBreathingPreset", "")))
		b.configurations.Set(user, saved)
	}
	if !p.audio.Initialized() {
		return nil
	}
	value, err := p.soundAudio(ctx, user, config, j.New("op", "breathing-selection"))
	if err != nil {
		return err
	}
	if objectValue(objectValue(value).Get("preset")).Get("filename") != filename {
		return nil
	}
	_, err = p.soundAudio(ctx, user, config, j.New("op", "breathing-stop"))
	return err
}

func (p *ExecutionProvider) soundEffect(ctx context.Context, effect *j.Object, call *physicalCall) *j.Object {
	config := objectValue(effect.Get("config"))
	switch effect.Get("method") {
	case "catalog":
		return audioOutcome(p.soundRequest(ctx, call.user, j.New("op", "available", "config", config)), nil)
	case "stop", "end-breathing":
		err := p.stopSound(ctx, call.user, stringValue(effect.Get("playbackId")), effect.Get("method") == "end-breathing", config)
		if err != nil {
			return physicalFailure(err)
		}
		return j.New("value", nil)
	case "play", "preview":
	default:
		return physicalFailure(errors.New("Unknown native sound operation"))
	}
	if message := effect.Get("messageId"); message != nil {
		b := &p.sound
		b.mu.Lock()
		loop := b.loop
		if loop == nil {
			loop = b.interrupted
		}
		b.mu.Unlock()
		if loop != nil && loop.user == call.user && j.DeepEqual(loop.message, message) {
			select {
			case <-loop.done:
			case <-ctx.Done():
				return physicalFailure(context.Cause(ctx))
			}
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	run := &soundPerformance{user: call.user, id: stringValue(effect.Get("playbackId")), cancel: cancel, done: make(chan struct{})}
	b := &p.sound
	if effect.Get("method") == "play" {
		if b.closed.Load() || !b.performance.CompareAndSwap(nil, run) {
			cancel()
			return physicalFailure(failure{409, "A sound performance is already in progress. Stop it before starting another."})
		}
		defer func() {
			b.mu.Lock()
			b.performance.CompareAndSwap(run, nil)
			close(run.done)
			if b.interrupted == run.after {
				b.interrupted = nil
			}
			run.after.finish()
			b.mu.Unlock()
		}()
	}
	defer cancel()
	value := effect.Get("catalog")
	if value == nil {
		var err error
		value, err = p.soundQuery(ctx, call.user, config, j.New("op", "load"))
		if err != nil {
			return physicalFailure(err)
		}
	}
	catalog := objectValue(value)
	if effect.Get("method") == "play" {
		duration := j.New("op", "duration")
		if effect.Has("duration") {
			duration.Set("value", effect.Get("duration"))
		}
		value, err := p.soundQuery(ctx, call.user, config, duration)
		if err != nil {
			return physicalFailure(err)
		}
		for _, row := range values(catalog.Get("presets")) {
			preset := objectValue(row)
			if preset.Get("name") == strings.TrimSpace(stringValue(effect.Get("sequence"))) && preset.Get("loop") == true && (effect.Get("includeDisabled") == true || preset.Get("enabled") == true) {
				value, err := p.startSoundLoop(ctx, call.user, effect.Copy().Merge(j.New("sequence", preset.Get("name"))), catalog, contextNumber(value))
				if err != nil {
					return physicalFailure(err)
				}
				return j.New("value", value)
			}
		}
	}
	request := j.New("op", "prepare-render", "sequence", effect.Get("sequence"), "catalog", catalog, "includeDisabled", effect.Get("includeDisabled"))
	if effect.Get("method") == "play" {
		request.Set("performanceId", uuid())
	}
	plan, err := p.soundQuery(ctx, call.user, config, request)
	if err != nil {
		return physicalFailure(err)
	}
	if effect.Get("method") != "play" {
		return audioOutcome(p.soundRequest(ctx, call.user, j.New("op", "render", "config", config, "plan", plan)), nil)
	}
	call.retain(func() error {
		_, err := p.soundQuery(context.Background(), call.user, config, j.New("op", "discard-performance", "plan", plan))
		return err
	})
	reply := p.soundRequest(ctx, call.user, j.New("op", "render-file", "config", config, "plan", plan))
	rendered, err := soundReply(reply)
	if err != nil && reply.Get("published") == true {
		// The WAV is complete. Repair its flush without decoding it again.
		rendered = reply.Get("result")
		for {
			_, err = p.soundQuery(ctx, call.user, config, j.New("op", "confirm-performance", "plan", plan))
			if err == nil {
				break
			}
			if stopped := executionPause(ctx, 250*time.Millisecond, nil); stopped != nil {
				err = stopped
				break
			}
		}
	}
	if err != nil {
		return physicalFailure(err)
	}
	volume := objectValue(effect.Get("settings")).Get("speechVolume")
	if volume == nil {
		volume = float64(1)
	}
	playback := p.playAudio(ctx, call.user, config, j.New("op", "play-file", "captureId", call.id, "path", objectValue(rendered).Get("path"), "devices", objectValue(effect.Get("settings")).Get("audioOutputDevices"), "volume", volume))
	if playback.Has("failure") {
		return playback
	}
	return j.New("value", objectValue(rendered).Without("path"))
}
