// Package host owns Clara's physical audio resources; application authorization
// and publication remain with Core and their existing owners.
package host

import (
	"context"
	_ "embed"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

//go:embed helpers/voice_detector.py
var voiceDetectorScript string

//go:embed helpers/breathing_player.py
var breathingPlayerScript string

type Runtime struct {
	ctx                          context.Context
	config                       Config
	generation                   string
	mu                           sync.Mutex
	recording                    *activeRecording
	captures                     map[string]*capturedWork
	inputMeters                  map[*inputMeter]struct{}
	inputUsers                   map[string]bool
	playback                     *foreground
	playbackOutputs              map[string]*Lease
	shuttingDown                 bool
	breathing                    *background
	breathStarting               bool
	breathErrorUser, breathError string
	meterMu                      sync.Mutex
	outputMeters                 *outputMeters
	routesMu                     sync.Mutex
	routes                       map[string]*route
	executable                   func(string) string
	ownerMu                      sync.Mutex
	owner                        *os.File
	voiceMu                      sync.Mutex
	voice                        *voiceListener
	voiceDeliveries              []VoiceDelivery
}

type Config struct {
	OwnerLockPath   string                    `json:"ownerLockPath,omitempty"`
	VoiceDelivery   func(VoiceDelivery) error `json:"-"`
	PlaybackStarted func(string) error        `json:"-"`
	AudioConfigPath string                    `json:"audioConfigPath"`
	AppRoot         string                    `json:"appRoot"`
	WakeRoot        string                    `json:"wakeRoot"`
	SpeechURL       string                    `json:"speechURL"`
	SpeechTimeoutMS int64                     `json:"speechTimeoutMs"`
	FFmpeg          string                    `json:"ffmpeg"`
}

func New(ctx context.Context, config Config) *Runtime {
	return &Runtime{ctx: ctx, config: config, generation: fmt.Sprintf("%d:%d", os.Getpid(), time.Now().UnixNano()), routes: map[string]*route{}, playbackOutputs: map[string]*Lease{}, captures: map[string]*capturedWork{}, inputMeters: map[*inputMeter]struct{}{}, inputUsers: map[string]bool{}, executable: func(name string) string { return name }}
}

// A replaced bridge may briefly coexist with its retiring process. Physical
// resources belong to exactly one worker until its children have been reaped.
func (r *Runtime) claimHost(ctx context.Context) error {
	r.ownerMu.Lock()
	defer r.ownerMu.Unlock()
	if r.owner != nil {
		return nil
	}
	config, err := transcription.ReadConfig(r.config.AudioConfigPath)
	if err != nil {
		return err
	}
	if config.CacheDir == "" {
		return fmt.Errorf("cacheDir is required for host audio ownership")
	}
	if err = storage.MkdirAll(config.CacheDir, 0700); err != nil {
		return err
	}
	root, err := storage.CanonicalPath(config.CacheDir)
	if err != nil {
		return err
	}
	lockPath := r.config.OwnerLockPath
	if lockPath == "" {
		lockPath = filepath.Join(root, "host.lock")
	}
	r.owner, err = storage.LockFile(ctx, lockPath)
	if err == nil {
		if cleanupErr := r.clearAbandonedRoutes(ctx); cleanupErr != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "Audio route cleanup needs repair:", cleanupErr)
		}
	}
	return err
}
func (r *Runtime) releaseHost() {
	r.ownerMu.Lock()
	defer r.ownerMu.Unlock()
	if r.owner != nil {
		_ = r.owner.Close()
		r.owner = nil
	}
}

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func array(v any) []any      { a, _ := v.([]any); return a }
func text(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}
func number(v any) (float64, bool) {
	n, ok := j.Number(v).(float64)
	return n, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}
func truth(v any) bool { return j.Bool(v) == true }

type cappedOutput struct {
	bytes  []byte
	limit  int
	cancel context.CancelFunc
	err    error
}

func (b *cappedOutput) Write(p []byte) (int, error) {
	if len(p) > b.limit-len(b.bytes) {
		b.err = fmt.Errorf("Audio command output exceeds configured byte limit")
		if b.cancel != nil {
			b.cancel()
		}
		return 0, b.err
	}
	b.bytes = append(b.bytes, p...)
	return len(p), nil
}

// Every child has a process group and parent-death protection. Canceling a
// control probe cannot strand a shell or a helper that inherited its pipes.
type process struct {
	*exec.Cmd
	done chan struct{}
}

func (p *process) Wait() error {
	err := p.Cmd.Wait()
	_ = killProcessGroup(p.Process.Pid)
	close(p.done)
	return err
}
func (p *process) Run() error {
	if err := p.Start(); err != nil {
		return err
	}
	return p.Wait()
}

func (r *Runtime) command(ctx context.Context, name string, args ...string) *process {
	cmd := exec.CommandContext(ctx, r.executable(name), args...)
	p := &process{Cmd: cmd, done: make(chan struct{})}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		// Exec's WaitDelay kills only its immediate child. A helper that ignores
		// TERM and retains an audio pipe must be killed with the rest of its group.
		go func() {
			timer := time.NewTimer(2 * time.Second)
			defer timer.Stop()
			select {
			case <-p.done:
			case <-timer.C:
				_ = killProcessGroup(cmd.Process.Pid)
			}
		}()
		if err == syscall.ESRCH {
			return nil
		}
		return err
	}
	cmd.WaitDelay = 2 * time.Second
	return p
}

func (r *Runtime) output(ctx context.Context, timeout time.Duration, limit int, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := r.command(ctx, name, args...)
	out, diagnostic := &cappedOutput{limit: limit, cancel: cancel}, &cappedOutput{limit: limit, cancel: cancel}
	cmd.Stdout = out
	cmd.Stderr = diagnostic
	err := cmd.Run()
	if out.err != nil {
		return nil, out.err
	}
	if diagnostic.err != nil {
		return nil, diagnostic.err
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if message := strings.TrimSpace(string(diagnostic.bytes)); message != "" {
			return nil, fmt.Errorf("%s: %w", message, err)
		}
		return nil, err
	}
	return out.bytes, nil
}

func killProcessGroup(pid int) error {
	err := syscall.Kill(-pid, syscall.SIGKILL)
	if err == syscall.ESRCH {
		return nil
	}
	return err
}

func decode(data []byte) (any, error) { return j.Decode(data) }

// Call exposes the native runtime without the legacy transport envelope.
func (r *Runtime) Call(ctx context.Context, request *j.Object) (any, error) {
	return r.dispatch(ctx, request)
}

// Close releases device routes only after their capture/playback processes exit.
func (r *Runtime) Close() {
	_ = r.ConfigureVoice(context.WithoutCancel(r.ctx), nil, nil)
	r.closeCaptures()
	r.ShutdownPlayback()
	r.SetOutputUsers(nil)
	r.ShutdownBreathing()
	r.releaseHost()
}
