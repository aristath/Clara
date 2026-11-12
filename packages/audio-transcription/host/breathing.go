package host

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The existing sample DSP helper remains a private child of the native owner.
// Core chooses presets; Go owns routing, controls and every process lifetime.
type background struct {
	user                   string
	path                   string
	preset                 any
	volume, relativeVolume float64
	device                 string
	selection              []string
	isDefault              bool
	cancel                 context.CancelFunc
	done                   chan struct{}
	control                io.WriteCloser
	controlMu              sync.Mutex
}

func (p *background) send(value any) error {
	p.controlMu.Lock()
	defer p.controlMu.Unlock()
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = p.control.Write(append(data, '\n'))
	return err
}
func (r *Runtime) breathingAvailableLocked(user string) error {
	if r.breathStarting {
		return errors.New("Breathing playback is changing; wait for the active request")
	}
	if r.breathing != nil && r.breathing.user != user {
		return errors.New("Clara's breathing output is in use by another user")
	}
	return nil
}
func (r *Runtime) BreathingAvailable(user string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.breathingAvailableLocked(user)
}
func (r *Runtime) BreathingSelection(user string) any {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.breathing
	if p == nil || p.user != user {
		return nil
	}
	return map[string]any{"preset": p.preset, "path": p.path, "device": p.device, "volume": p.volume, "isDefault": p.isDefault, "selection": p.selection}
}
func (r *Runtime) BreathingStatus(user string) any {
	r.mu.Lock()
	defer r.mu.Unlock()
	p := r.breathing
	if p != nil && p.user == user {
		source := "tool"
		if p.isDefault {
			source = "default"
		}
		return j.New("playing", true, "preset", p.preset, "volume", p.volume, "device", p.device, "pausedForSpeech", r.playback != nil, "inferenceRunning", false, "source", source)
	}
	var err any
	if r.breathErrorUser == user && r.breathError != "" {
		err = r.breathError
	}
	return j.New("playing", false, "error", err)
}
func (r *Runtime) BreathingCanConfigure(user string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.breathingAvailableLocked(user) == nil
}
func (r *Runtime) BreathingVolume(volume float64) error {
	if math.IsNaN(volume) || math.IsInf(volume, 0) || volume < 0 || volume > 1 {
		return errors.New("volume must be between 0 and 1")
	}
	r.mu.Lock()
	p := r.breathing
	gain := 0.0
	if p != nil {
		p.volume = volume * p.relativeVolume
		gain = p.volume
	}
	r.mu.Unlock()
	if p != nil {
		return p.send(j.New("volume", gain))
	}
	return nil
}
func (r *Runtime) PauseBreathing(ctx context.Context, playing bool) error {
	r.mu.Lock()
	p := r.breathing
	r.mu.Unlock()
	if p == nil {
		return nil
	}
	if err := p.send(j.New("muted", playing)); err != nil {
		return err
	}
	if playing {
		timer := time.NewTimer(100 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
		}
	}
	return nil
}
func (r *Runtime) stopBackground(p *background, fadeMS float64) {
	if p == nil {
		return
	}
	if fadeMS > 0 {
		if p.send(j.New("fadeOutMilliseconds", fadeMS)) == nil {
			timer := time.NewTimer(time.Duration(fadeMS+500) * time.Millisecond)
			select {
			case <-p.done:
				timer.Stop()
				return
			case <-timer.C:
			case <-r.ctx.Done():
				timer.Stop()
			}
		}
	}
	p.cancel()
	<-p.done
}
func (r *Runtime) StopBreathing(user string, fadeMS float64) error {
	r.mu.Lock()
	err := r.breathingAvailableLocked(user)
	p := r.breathing
	r.mu.Unlock()
	if err != nil {
		return err
	}
	r.stopBackground(p, fadeMS)
	return nil
}
func (r *Runtime) ShutdownBreathing() {
	r.mu.Lock()
	p := r.breathing
	r.mu.Unlock()
	r.stopBackground(p, 0)
}

func (r *Runtime) StartBreathing(ctx context.Context, user string, preset any, path string, volume, baseVolume float64, devices []string, isDefault, sequence bool, fadeMS float64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if math.IsNaN(volume) || math.IsInf(volume, 0) || volume < 0 || volume > 1 {
		return errors.New("volume must be between 0 and 1")
	}
	r.mu.Lock()
	if err := r.breathingAvailableLocked(user); err != nil {
		r.mu.Unlock()
		return err
	}
	r.breathStarting = true
	r.mu.Unlock()
	defer func() { r.mu.Lock(); r.breathStarting = false; r.mu.Unlock() }()
	outputs, err := r.devices(ctx, false)
	if err != nil {
		return &unavailableDevice{"Clara's audio outputs are unavailable. Check the host audio service and pactl installation.", err}
	}
	lease, err := r.acquireOutput(ctx, devices, outputs)
	if err != nil {
		return err
	}
	retained := false
	defer func() {
		if !retained {
			_ = lease.Release()
		}
	}()
	r.mu.Lock()
	old := r.breathing
	r.mu.Unlock()
	r.stopBackground(old, 0)
	if err = ctx.Err(); err != nil {
		return err
	}
	root, cancel := context.WithCancel(r.ctx)
	forward := context.AfterFunc(ctx, cancel)
	defer forward()
	kind := "--file"
	if sequence {
		kind = "--sequence"
	}
	cmd := r.command(root, "python3", filepath.Join(r.config.AppRoot, "scripts/clara-breathing-player.py"), kind, path, "--device", lease.ID, "--volume", strconv.FormatFloat(baseVolume*volume, 'f', -1, 64), "--user", user, "--fade-in-ms", strconv.FormatFloat(fadeMS, 'f', -1, 64))
	control, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		control.Close()
		cancel()
		return err
	}
	diagnostic := &tailOutput{limit: 4000}
	cmd.Stderr = diagnostic
	if err = cmd.Start(); err != nil {
		control.Close()
		stdout.Close()
		cancel()
		r.mu.Lock()
		r.breathErrorUser, r.breathError = user, err.Error()
		r.mu.Unlock()
		return err
	}
	p := &background{user: user, path: path, preset: preset, volume: volume * baseVolume, relativeVolume: volume, device: lease.ID, selection: append([]string{}, devices...), isDefault: isDefault, cancel: cancel, done: make(chan struct{}), control: control}
	r.mu.Lock()
	r.breathing = p
	r.breathError = ""
	r.breathErrorUser = ""
	muted := r.playback != nil
	r.mu.Unlock()
	retained = true
	ready := make(chan error, 1)
	go func() {
		var event struct {
			Ready bool `json:"ready"`
		}
		err := json.NewDecoder(stdout).Decode(&event)
		if err == nil && !event.Ready {
			err = errors.New("Breathing player failed to start")
		}
		ready <- err
		_, _ = io.Copy(io.Discard, stdout)
	}()
	go func() {
		err := cmd.Wait()
		wasCanceled := root.Err() != nil
		cancel()
		_ = control.Close()
		r.mu.Lock()
		if r.breathing == p {
			r.breathing = nil
		}
		if err != nil && !wasCanceled {
			r.breathErrorUser = user
			r.breathError = strings.TrimSpace(diagnostic.String())
			if r.breathError == "" {
				r.breathError = "Breathing player exited: " + err.Error()
			}
		}
		r.mu.Unlock()
		_ = lease.Release()
		close(p.done)
	}()
	_ = p.send(j.New("muted", muted))
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	select {
	case err = <-ready:
	case <-ctx.Done():
		err = errors.New("Breathing start cancelled")
	case <-p.done:
		err = errors.New("Breathing player failed to start")
	case <-timer.C:
		err = errors.New("Breathing player did not confirm startup")
	}
	if err != nil {
		cancel()
		<-p.done
		return err
	}
	return nil
}

type tailOutput struct {
	mu    sync.Mutex
	bytes []byte
	limit int
}

func (b *tailOutput) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(data)
	if n >= b.limit {
		b.bytes = append(b.bytes[:0], data[n-b.limit:]...)
	} else {
		b.bytes = append(b.bytes, data...)
		if len(b.bytes) > b.limit {
			b.bytes = append([]byte(nil), b.bytes[len(b.bytes)-b.limit:]...)
		}
	}
	return n, nil
}
func (b *tailOutput) String() string { b.mu.Lock(); defer b.mu.Unlock(); return string(b.bytes) }
