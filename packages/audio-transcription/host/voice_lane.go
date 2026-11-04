package host

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf16"
)

type voiceLane struct {
	v       *voiceListener
	mic     microphone
	ctx     context.Context
	cancel  context.CancelFunc
	events  chan<- voiceLaneEvent
	begin   <-chan struct{}
	done    chan struct{}
	mu      sync.Mutex
	pending map[int][]byte
}

func newVoiceLane(v *voiceListener, mic microphone, events chan<- voiceLaneEvent, begin <-chan struct{}) *voiceLane {
	ctx, cancel := context.WithCancel(v.ctx)
	return &voiceLane{v: v, mic: mic, ctx: ctx, cancel: cancel, events: events, begin: begin, done: make(chan struct{}), pending: map[int][]byte{}}
}
func (l *voiceLane) emit(event voiceLaneEvent) {
	event.id = l.mic.ID
	select {
	case l.events <- event:
	case <-l.v.ctx.Done():
	}
}
func (l *voiceLane) run() {
	defer close(l.done)
	defer l.cancel()
	defer func() {
		if l.v.ctx.Err() == nil {
			l.emit(voiceLaneEvent{err: errors.New("Microphone or CPU wake detector disconnected")})
		}
	}()
	python := filepath.Join(l.v.r.config.WakeRoot, ".venv/bin/python")
	cmd := l.v.r.command(l.ctx, python, filepath.Join(l.v.r.config.AppRoot, "scripts/clara-voice-detector.py"))
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	defer stdout.Close()
	cmd.Stderr = io.Discard
	if err = cmd.Start(); err != nil {
		return
	}
	var captured chan struct{}
	var written chan struct{}
	defer func() {
		l.cancel()
		_ = stdin.Close()
		_ = cmd.Wait()
		if captured != nil {
			<-captured
		}
		if written != nil {
			<-written
		}
	}()
	timer := time.AfterFunc(15*time.Second, l.cancel)
	defer timer.Stop()
	config, _ := json.Marshal(map[string]any{"phrase": l.v.target.Phrase, "threshold": l.v.target.Threshold, "mode": l.v.target.Mode})
	if _, err = stdin.Write(append(config, '\n')); err != nil {
		return
	}
	lines := bufio.NewScanner(stdout)
	lines.Buffer(make([]byte, 4096), 4*4096+1)
	started := false
	for lines.Scan() {
		line := lines.Text()
		if len(utf16.Encode([]rune(line))) > 4096 {
			return
		}
		value, err := decode([]byte(line))
		event := object(value)
		if err != nil || event == nil {
			return
		}
		if event.Get("type") == "ready" && !started {
			if event.Get("provider") != "cpu" || event.Get("phrase") != l.v.target.Phrase {
				return
			}
			started = true
			timer.Stop()
			l.emit(voiceLaneEvent{ready: true})
			select {
			case <-l.ctx.Done():
				return
			case <-l.begin:
			}
			captured = make(chan struct{})
			frames := make(chan []byte, 64)
			written = make(chan struct{})
			go func() {
				defer close(written)
				for {
					select {
					case <-l.ctx.Done():
						return
					case frame := <-frames:
						if n, err := stdin.Write(frame); err != nil || n != len(frame) {
							l.cancel()
							return
						}
					}
				}
			}()
			go func() { defer close(captured); l.capture(frames) }()
			continue
		}
		index, valid := number(event.Get("index"))
		wake, wakeOK := event.Get("wake").(bool)
		speech, speechOK := event.Get("speech").(bool)
		if !started || event.Get("type") != "frame" || !valid || index < 0 || math.Trunc(index) != index || !wakeOK || !speechOK {
			return
		}
		l.mu.Lock()
		frame := l.pending[int(index)]
		delete(l.pending, int(index))
		l.mu.Unlock()
		if frame == nil {
			return
		}
		l.emit(voiceLaneEvent{index: int(index), frame: &detectedFrame{bytes: frame, wake: wake, speech: speech}})
	}
}
func (l *voiceLane) capture(detector chan<- []byte) {
	ctx, cancel := context.WithCancel(l.ctx)
	defer cancel()
	cmd := l.v.r.command(ctx, "parec", "--device="+l.mic.ID, "--raw", "--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=80", "--process-time-msec=40", "--client-name=Clara", "--stream-name=Clara wake listener", "--property=node.dont-fallback=true", "--property=node.dont-reconnect=true")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		l.cancel()
		return
	}
	cmd.Stderr = io.Discard
	if err = cmd.Start(); err != nil {
		l.cancel()
		return
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	meter := l.v.r.openInputMeter(l.v.target.UserID)
	defer meter.Close()
	input := io.TeeReader(stdout, writerFunc(func(data []byte) (int, error) { meter.Write(data); return len(data), nil }))
	for index := 0; ; index++ {
		frame := make([]byte, voiceFrameBytes)
		if _, err = io.ReadFull(input, frame); err != nil {
			l.cancel()
			return
		}
		l.mu.Lock()
		if len(l.pending) >= 64 {
			l.mu.Unlock()
			l.cancel()
			return
		}
		l.pending[index] = frame
		l.mu.Unlock()
		select {
		case detector <- frame:
		case <-l.ctx.Done():
			return
		default:
			l.cancel()
			return
		}
	}
}
