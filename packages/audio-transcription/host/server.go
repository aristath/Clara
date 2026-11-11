package host

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sync"
	"syscall"

	transcription "github.com/aristath/go-audio-transcription"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Server shares one host owner between synchronous state queries and long-lived
// async operations. Cancellation is admitted in pipe order before dispatch.
type Server struct {
	ctx     context.Context
	cancel  context.CancelFunc
	mu      sync.Mutex
	r       *Runtime
	jobs    map[string]context.CancelFunc
	pending sync.WaitGroup
	closed  bool
	streams int
}

// Stream shares the retained runtime but gives each deliberate consumer its own
// cancellation and backpressure. Only formats used by current consumers exist.
func (s *Server) Stream(ctx context.Context, request *j.Object, format string, output io.Writer) (*j.Object, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, context.Canceled
	}
	if s.r == nil {
		s.r = New(s.ctx, RequestConfig(request))
	}
	r := s.r
	s.streams++
	s.pending.Add(1)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.streams--
		s.mu.Unlock()
		s.pending.Done()
	}()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	if format == "ogg" {
		return nil, r.SpeechMedia(ctx, request.Get("input"), output)
	}
	encoder := json.NewEncoder(output)
	metadata, err := r.Speech(ctx, request.Get("input"), func(pcm []byte) error {
		if format == "pcm" {
			_, err := output.Write(pcm)
			return err
		}
		return encoder.Encode(j.New("type", "audio", "pcm", base64.StdEncoding.EncodeToString(pcm)))
	})
	if err == nil && format == "ndjson" {
		err = encoder.Encode(j.New("type", "done", "metadata", metadata))
	}
	return metadata, err
}

func (s *Server) ActiveStreams() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams
}

func (s *Server) Initialized() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.r != nil
}

func (s *Server) ActiveWork() int {
	s.mu.Lock()
	active, r := len(s.jobs)+s.streams, s.r
	s.mu.Unlock()
	if r != nil {
		r.mu.Lock()
		voice := r.voice
		active += len(r.voiceDeliveries)
		if r.playback != nil || r.recording != nil {
			active++
		}
		r.mu.Unlock()
		if voice != nil {
			voice.mu.Lock()
			if voice.state.Phase == "recording" || voice.state.Phase == "transcribing" {
				active++
			}
			voice.mu.Unlock()
		}
	}
	return active
}

func NewServer(ctx context.Context) *Server {
	ctx, cancel := context.WithCancel(ctx)
	return &Server{ctx: ctx, cancel: cancel, jobs: map[string]context.CancelFunc{}}
}
func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.cancel()
	s.pending.Wait()
	s.mu.Lock()
	r := s.r
	s.mu.Unlock()
	if r != nil {
		_ = r.ConfigureVoice(context.WithoutCancel(s.ctx), nil, nil)
		r.closeCaptures()
		r.ShutdownPlayback()
		r.SetOutputUsers(nil)
		r.ShutdownBreathing()
		r.releaseHost()
	}
}
func (s *Server) Accept(data []byte) func() []byte {
	value, err := decode(data)
	envelope := object(value)
	q := object(envelope.Get("request"))
	reply := func(result any, err error) []byte {
		v := map[string]any{"result": result}
		if err != nil {
			v["error"] = err.Error()
			var unavailable *unavailableDevice
			if errors.As(err, &unavailable) && q.Get("op") != "inputs" && q.Get("op") != "capture" {
				v["status"] = 503
			}
			var playback *playbackUnavailable
			if errors.As(err, &playback) {
				v["status"] = playback.status
			}
			var errno syscall.Errno
			if errors.As(err, &errno) {
				v["errno"] = -int(errno)
			}
		}
		data, err := json.Marshal(map[string]any{"id": envelope.Get("id"), "reply": map[string]any{"value": v}})
		if err != nil {
			data, _ = json.Marshal(map[string]any{"id": envelope.Get("id"), "reply": map[string]any{"error": err.Error()}})
		}
		return data
	}
	if err != nil || q == nil {
		if err == nil {
			err = errors.New("Audio request is required")
		}
		return func() []byte { return reply(nil, err) }
	}
	id := text(q.Get("requestId"))
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return func() []byte { return reply(nil, context.Canceled) }
	}
	if q.Get("op") == "cancel" {
		if cancel := s.jobs[id]; cancel != nil {
			cancel()
		}
		s.mu.Unlock()
		return func() []byte { return reply(nil, nil) }
	}
	if s.r == nil {
		s.r = New(s.ctx, RequestConfig(q))
	}
	r := s.r
	ctx, cancel := context.WithCancel(s.ctx)
	if id != "" {
		s.jobs[id] = cancel
	}
	s.pending.Add(1)
	s.mu.Unlock()
	return func() []byte {
		defer s.pending.Done()
		defer cancel()
		defer func() { s.mu.Lock(); delete(s.jobs, id); s.mu.Unlock() }()
		result, err := r.dispatch(ctx, q)
		return reply(result, err)
	}
}
func stringsFrom(value any) []string {
	out := []string{}
	for _, v := range array(value) {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}
func mapFrom(value any) map[string]any {
	out := map[string]any{}
	v := object(value)
	for _, key := range v.Keys() {
		out[key] = v.Get(key)
	}
	return out
}
func (r *Runtime) dispatch(ctx context.Context, q *j.Object) (any, error) {
	op := q.Get("op")
	if op == "reserve-playback" || op == "capture" || op == "breathing-start" || (op == "meter-users" && len(array(q.Get("outputUsers"))) > 0) {
		if err := r.claimHost(ctx); err != nil {
			return nil, err
		}
	}
	user, id := text(q.Get("userId")), text(q.Get("captureId"))
	devices := stringsFrom(q.Get("devices"))
	volume, _ := number(q.Get("volume"))
	switch q.Get("op") {
	case "inputs":
		v, err := r.Inputs(ctx)
		return map[string]any{"inputs": v}, err
	case "outputs":
		return r.Outputs(ctx, devices)
	case "state":
		return j.New("playback", r.PlaybackActive(), "recording", r.RecordingActive(), "pid", os.Getpid(), "generation", r.generation), nil
	case "reserve-playback":
		return nil, r.ReservePlayback(ctx, user, id)
	case "release-playback":
		if err := r.ReleasePlayback(user, id); err != nil {
			return map[string]any{"cleanupWarning": "Audio output cleanup failed: " + err.Error()}, nil
		}
		return nil, nil
	case "stop-playback":
		r.StopPlayback(user)
		return nil, nil
	case "shutdown-playback":
		r.ShutdownPlayback()
		return nil, nil
	case "play-file":
		return r.PlayFile(ctx, user, id, text(q.Get("path")), devices, volume)
	case "play-speech":
		return r.PlaySpeech(ctx, user, id, q.Get("input"), devices, volume)
	case "test-output":
		return r.TestOutput(ctx, user, id, devices, volume)
	case "speech-volume":
		return nil, r.SpeechVolume(ctx, volume)
	case "capture":
		seconds, _ := number(q.Get("seconds"))
		return r.Capture(ctx, user, id, text(q.Get("device")), seconds, truth(q.Get("recognize")), mapFrom(q.Get("options")))
	case "recover-capture":
		seconds, _ := number(q.Get("seconds"))
		return r.RecoverCapture(ctx, user, id, text(q.Get("device")), seconds)
	case "stop-recording":
		r.StopRecording(user)
		return nil, nil
	case "confirm-capture":
		return nil, r.ConfirmCapture(user, id)
	case "finish-recognition":
		return r.FinishRecognition(ctx, user, id)
	case "cancel-capture":
		r.CancelCapture(user, id)
		return nil, nil
	case "discard-capture":
		return nil, r.DiscardCapture(user, id)
	case "meter-users":
		r.SetInputUsers(stringsFrom(q.Get("inputUsers")))
		r.SetOutputUsers(stringsFrom(q.Get("outputUsers")))
		return nil, nil
	case "levels":
		input := r.inputLevels(truth(q.Get("reset")))
		if _, subscribed := input[user]; !subscribed {
			input[user] = r.InputLevel(user)
		}
		return map[string]any{"input": input, "output": r.outputLevels(truth(q.Get("reset")))}, nil
	case "speech-voices":
		return r.SpeechVoices(ctx)
	case "prepare-speech":
		return r.PrepareSpeech(ctx, q.Get("input"))
	case "speech-reference-wav":
		return r.SpeechReferenceWAV(ctx, q.Get("input"))
	case "clone-prompt":
		v, err := r.SpeechClonePrompt(ctx, q.Get("input"))
		return base64.StdEncoding.EncodeToString(v), err
	case "recognition-status":
		return r.RecognitionStatus(ctx)
	case "transcribe-file":
		config, err := transcription.LoadConfig(r.config.AudioConfigPath)
		if err != nil {
			return nil, err
		}
		options := object(q.Get("options"))
		tokens, _ := number(options.Get("max_new_tokens"))
		result, err := transcription.Transcribe(ctx, config, text(q.Get("path")), transcription.Options{Language: text(options.Get("language")), Context: text(options.Get("context")), MaxNewTokens: int(tokens)})
		result.Language = recognitionLanguageCode(result.Language)
		return result, err
	case "voice-configure":
		value := object(q.Get("target"))
		if value == nil {
			return nil, r.ConfigureVoice(ctx, nil, nil)
		}
		threshold, _ := number(value.Get("threshold"))
		expires, _ := number(value.Get("expiresAt"))
		target := &VoiceTarget{UserID: text(value.Get("userId")), SessionID: text(value.Get("sessionId")), ClientID: text(value.Get("clientId")), Mode: text(value.Get("mode")), Phrase: text(value.Get("phrase")), Threshold: threshold, Paused: truth(value.Get("paused")), ExpiresAt: int64(expires)}
		return nil, r.ConfigureVoice(ctx, target, devices)
	case "voice-drain":
		return nil, r.DrainVoice(ctx)
	case "voice-status":
		return r.VoiceStatus(user, text(q.Get("sessionId")), text(q.Get("clientId"))), nil
	case "voice-poll":
		return map[string]any{"generation": r.generation, "deliveries": r.VoiceDeliveries(user)}, nil
	case "voice-pending-users":
		return r.PendingVoiceUsers(), nil
	case "voice-ack":
		r.AcknowledgeVoice(user, text(q.Get("utteranceId")))
		return nil, nil
	case "voice-error":
		r.mu.Lock()
		v := r.voice
		r.mu.Unlock()
		if v != nil && v.target.UserID == user {
			v.update(func(s *VoiceState) {
				if s.UtteranceID != nil && *s.UtteranceID == text(q.Get("utteranceId")) {
					s.Phase = "error"
					s.Error = text(q.Get("error"))
					s.Partial = text(q.Get("partial"))
				}
			})
		}
		return nil, nil
	case "breathing-status":
		return r.BreathingStatus(user), nil
	case "breathing-selection":
		return r.BreathingSelection(user), nil
	case "breathing-available":
		return nil, r.BreathingAvailable(user)
	case "breathing-can-configure":
		return r.BreathingCanConfigure(user), nil
	case "breathing-volume":
		return nil, r.BreathingVolume(volume)
	case "breathing-pause":
		return nil, r.PauseBreathing(ctx, r.PlaybackActive())
	case "breathing-stop":
		fade, _ := number(q.Get("fadeMs"))
		return nil, r.StopBreathing(user, fade)
	case "breathing-shutdown":
		r.ShutdownBreathing()
		return nil, nil
	case "breathing-start":
		base, _ := number(q.Get("baseVolume"))
		fade, _ := number(q.Get("fadeMs"))
		return nil, r.StartBreathing(ctx, user, q.Get("preset"), text(q.Get("path")), volume, base, devices, truth(q.Get("isDefault")), truth(q.Get("sequence")), fade)
	default:
		value, _ := json.Marshal(q.Get("op"))
		return nil, errors.New("Unknown audio operation: " + string(value))
	}
}
