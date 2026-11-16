package host

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
)

const voiceFrameBytes = 2560

type VoiceTarget struct {
	UserID    string  `json:"userId"`
	SessionID string  `json:"sessionId"`
	ClientID  string  `json:"clientId"`
	Mode      string  `json:"mode"`
	Phrase    string  `json:"phrase"`
	Threshold float64 `json:"threshold"`
	Paused    bool    `json:"paused"`
	ExpiresAt int64   `json:"expiresAt"`
}
type VoiceState struct {
	Phase        string  `json:"phase"`
	Partial      string  `json:"partial"`
	Error        string  `json:"error"`
	Warning      string  `json:"warning"`
	Owned        bool    `json:"owned"`
	SessionID    *string `json:"sessionId"`
	ClientID     *string `json:"clientId"`
	Mode         *string `json:"mode"`
	UtteranceID  *string `json:"utteranceId"`
	WakeDetected bool    `json:"wakeDetected"`
}
type VoiceDelivery struct {
	Target         VoiceTarget          `json:"target"`
	UtteranceID    string               `json:"utteranceId"`
	Text           string               `json:"text"`
	Transcriptions []VoiceTranscription `json:"transcriptions,omitempty"`
}
type voiceListener struct {
	r           *Runtime
	target      VoiceTarget
	fingerprint string
	ctx         context.Context
	cancel      context.CancelFunc
	done        chan struct{}
	renew       chan struct{}
	expires     atomic.Int64
	draining    atomic.Bool
	mu          sync.Mutex
	state       VoiceState
	liveIDs     []string
}

func (r *Runtime) ConfigureVoice(ctx context.Context, target *VoiceTarget, devices []string) error {
	r.voiceMu.Lock()
	defer r.voiceMu.Unlock()
	r.mu.Lock()
	old := r.voice
	r.mu.Unlock()
	if target != nil {
		copy := *target
		copy.ExpiresAt = 0
		data, _ := json.Marshal([]any{copy, devices})
		fingerprint := string(data)
		if old != nil && old.fingerprint == fingerprint {
			old.expires.Store(target.ExpiresAt)
			select {
			case old.renew <- struct{}{}:
			default:
			}
			alive := true
			select {
			case <-old.done:
				alive = false
			default:
			}
			old.mu.Lock()
			state := old.state
			live := append([]string{}, old.liveIDs...)
			old.mu.Unlock()
			if alive {
				if state.Warning == "" || state.Phase != "listening" {
					return nil
				}
				inputs, err := r.Inputs(ctx)
				if err != nil {
					return err
				}
				available := []string{}
				selected := devices
				if len(selected) == 0 {
					for _, input := range inputs {
						if input.IsDefault {
							selected = append(selected, input.ID)
						}
					}
				}
				for _, id := range selected {
					for _, input := range inputs {
						if input.ID == id && input.Available && (input.Muted == nil || !*input.Muted) {
							available = append(available, id)
							break
						}
					}
				}
				sort.Strings(available)
				sort.Strings(live)
				if reflect.DeepEqual(available, live) {
					return nil
				}
			}
		}
		if err := r.claimHost(ctx); err != nil {
			return err
		}
		if old != nil {
			old.cancel()
			<-old.done
		}
		root, cancel := context.WithCancel(r.ctx)
		v := &voiceListener{r: r, target: *target, fingerprint: fingerprint, ctx: root, cancel: cancel, done: make(chan struct{}), renew: make(chan struct{}, 1)}
		v.expires.Store(target.ExpiresAt)
		v.state = VoiceState{Phase: "starting", Owned: true, SessionID: &v.target.SessionID, ClientID: &v.target.ClientID, Mode: &v.target.Mode}
		if target.Paused {
			v.state.Phase = "paused"
		}
		r.mu.Lock()
		r.voice = v
		r.mu.Unlock()
		go v.run(append([]string{}, devices...))
		return nil
	}
	if old != nil {
		old.cancel()
		<-old.done
	}
	r.mu.Lock()
	r.voice = nil
	r.mu.Unlock()
	return nil
}
func (r *Runtime) VoiceStatus(user, session, client string) VoiceState {
	r.mu.Lock()
	v := r.voice
	r.mu.Unlock()
	empty := VoiceState{Phase: "disabled"}
	if v == nil {
		empty.Owned = session == "" && client == ""
		return empty
	}
	if user != v.target.UserID || (session != "" && session != v.target.SessionID) || (client != "" && client != v.target.ClientID) {
		return empty
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.state
}

// Full-owner handoff stops new utterances while the current capture/recognition
// finishes. Core-only replacement never calls this method.
func (r *Runtime) DrainVoice(ctx context.Context) error {
	r.voiceMu.Lock()
	defer r.voiceMu.Unlock()
	r.mu.Lock()
	v := r.voice
	r.mu.Unlock()
	if v == nil {
		return nil
	}
	v.draining.Store(true)
	v.mu.Lock()
	busy := v.state.Phase == "recording" || v.state.Phase == "transcribing"
	v.mu.Unlock()
	if !busy {
		v.cancel()
	}
	select {
	case <-v.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Polling is observation. Retain each original target and utterance until Core
// has stored its canonical command or explicitly rejected that delivery.
func (r *Runtime) VoiceDeliveries(user string) []VoiceDelivery {
	r.mu.Lock()
	defer r.mu.Unlock()
	events := []VoiceDelivery{}
	for _, event := range r.voiceDeliveries {
		if event.Target.UserID == user {
			events = append(events, event)
		}
	}
	return events
}

func (r *Runtime) AcknowledgeVoice(user, utterance string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.voiceDeliveries = slices.DeleteFunc(r.voiceDeliveries, func(event VoiceDelivery) bool {
		return event.Target.UserID == user && event.UtteranceID == utterance
	})
}

func (r *Runtime) PendingVoiceUsers() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	users := []string{}
	for _, event := range r.voiceDeliveries {
		if !slices.Contains(users, event.Target.UserID) {
			users = append(users, event.Target.UserID)
		}
	}
	return users
}
func (v *voiceListener) update(fn func(*VoiceState)) { v.mu.Lock(); fn(&v.state); v.mu.Unlock() }
func (v *voiceListener) fail(err error) {
	v.update(func(s *VoiceState) {
		s.Phase = "error"
		s.Error = err.Error()
		s.Partial = ""
		s.UtteranceID = nil
		s.WakeDetected = false
	})
}

type detectedFrame struct {
	bytes        []byte
	wake, speech bool
}
type voiceLaneEvent struct {
	id    string
	ready bool
	frame *detectedFrame
	index int
	err   error
}
type voiceFrames struct {
	frames       map[string][]byte
	wake, speech bool
}
type voiceFinished struct {
	result    pairedResult
	err       error
	utterance string
}

func (v *voiceListener) run(selection []string) {
	defer close(v.done)
	defer v.cancel()
	if v.target.Paused {
		<-v.ctx.Done()
		return
	}
	config, err := transcription.ReadConfig(v.r.config.AudioConfigPath)
	if err != nil {
		v.fail(err)
		return
	}
	inputs, err := v.r.Inputs(v.ctx)
	if err != nil {
		v.fail(err)
		return
	}
	if len(selection) == 0 {
		for _, input := range inputs {
			if input.IsDefault {
				selection = append(selection, input.ID)
			}
		}
	}
	microphones := []microphone{}
	seen := map[string]bool{}
	for _, id := range selection {
		if seen[id] {
			continue
		}
		seen[id] = true
		backend := len(seen) - 1
		var found *Device
		for _, input := range inputs {
			if input.ID == id {
				copy := input
				found = &copy
				break
			}
		}
		if found == nil || !found.Available || (found.Muted != nil && *found.Muted) {
			v.update(func(s *VoiceState) {
				s.Warning = "Some selected microphones are unavailable or muted; listening uses the remaining selected microphones."
			})
			continue
		}
		microphones = append(microphones, microphone{Device: *found, BackendIndex: backend})
	}
	if len(microphones) == 0 {
		v.fail(errors.New("The selected microphones are unavailable or muted. Choose another microphone in Settings."))
		return
	}
	if len(microphones) > len(config.StreamingBaseURLs) {
		v.fail(errors.New("More microphones selected than configured transcription instances"))
		return
	}
	events := make(chan voiceLaneEvent, 64)
	begin := make(chan struct{})
	lanes := map[string]*voiceLane{}
	queues := map[string]map[int]detectedFrame{}
	ready := map[string]bool{}
	for _, mic := range microphones {
		lane := newVoiceLane(v, mic, events, begin)
		lanes[mic.ID] = lane
		queues[mic.ID] = map[int]detectedFrame{}
		go lane.run()
	}
	started := false
	launch := func() {
		if started || len(lanes) == 0 {
			return
		}
		for id := range lanes {
			if !ready[id] {
				return
			}
		}
		started = true
		close(begin)
		v.update(func(s *VoiceState) {
			if s.Phase == "starting" {
				s.Phase = "listening"
			}
		})
	}
	setLive := func() {
		ids := []string{}
		for id := range lanes {
			ids = append(ids, id)
		}
		v.mu.Lock()
		v.liveIDs = ids
		v.mu.Unlock()
	}
	setLive()
	var stream *pairedRecognition
	defer func() {
		if stream != nil {
			stream.Cancel()
		}
	}()
	finishing := false
	frames, quiet, nextFrame := 0, 0, 0
	var cooldown time.Time
	prebuffer := []map[string][]byte{}
	backlog := []voiceFrames{}
	finished := make(chan voiceFinished, 1)
	var utterance string
	var consume func(voiceFrames) error
	consume = func(event voiceFrames) error {
		if v.r.PlaybackActive() || v.r.RecordingActive() {
			prebuffer = nil
			cooldown = time.Now().Add(1500 * time.Millisecond)
			if stream != nil && !finishing {
				stream.Cancel()
				stream = nil
				frames = 0
			}
			if !finishing {
				v.update(func(s *VoiceState) { s.Phase = "paused"; s.Partial = ""; s.WakeDetected = false })
			}
			return nil
		}
		if finishing {
			if v.target.Mode == "always-on" {
				if len(backlog) >= 100 {
					return errors.New("Transcription cannot keep up with the microphones")
				}
				backlog = append(backlog, event)
			} else {
				prebuffer = nil
			}
			return nil
		}
		if time.Now().Before(cooldown) {
			prebuffer = nil
			return nil
		}
		v.update(func(s *VoiceState) {
			if s.Phase == "paused" {
				s.Phase = "listening"
			}
		})
		if stream != nil {
			frames++
			stream.Write(event.frames)
			if event.speech {
				quiet = 0
			} else {
				quiet++
			}
			if quiet >= 63 || frames >= 1500 {
				prebuffer = nil
				finishing = true
				v.update(func(s *VoiceState) { s.Phase = "transcribing" })
				current, id := stream, utterance
				go func() {
					result, err := current.Finish()
					select {
					case finished <- voiceFinished{result, err, id}:
					case <-v.ctx.Done():
					}
				}()
			}
			return nil
		}
		prebuffer = append(prebuffer, event.frames)
		if len(prebuffer) > 25 {
			prebuffer = prebuffer[1:]
		}
		if (v.target.Mode == "always-on" && !event.speech) || (v.target.Mode != "always-on" && !event.wake) {
			return nil
		}
		var uuid [16]byte
		if _, err = rand.Read(uuid[:]); err != nil {
			return err
		}
		uuid[6] = uuid[6]&15 | 64
		uuid[8] = uuid[8]&63 | 128
		utterance = fmt.Sprintf("%x-%x-%x-%x-%x", uuid[:4], uuid[4:6], uuid[6:8], uuid[8:10], uuid[10:])
		id := utterance
		v.mu.Lock()
		if v.draining.Load() {
			v.mu.Unlock()
			return nil
		}
		v.state.Error, v.state.Partial = "", ""
		v.state.Phase, v.state.UtteranceID = "recording", &id
		v.state.WakeDetected = v.target.Mode != "always-on" && event.wake
		v.mu.Unlock()
		frames = len(prebuffer)
		quiet = 0
		live := []microphone{}
		for _, mic := range microphones {
			if lanes[mic.ID] != nil {
				live = append(live, mic)
			}
		}
		phrase := v.target.Phrase
		if v.target.Mode == "always-on" {
			phrase = ""
		}
		recognitionConfig, loadErr := transcription.ReadConfig(v.r.config.AudioConfigPath)
		if loadErr != nil {
			return loadErr
		}
		stream, err = openPaired(v.ctx, recognitionConfig, live, phrase, func(text string) {
			v.update(func(s *VoiceState) {
				if v.ctx.Err() == nil && s.UtteranceID != nil && *s.UtteranceID == id && (s.Phase == "recording" || s.Phase == "transcribing") {
					s.Partial = text
				}
			})
		})
		if err != nil {
			return err
		}
		for _, frame := range prebuffer {
			stream.Write(frame)
		}
		prebuffer = nil
		return nil
	}
	drop := func(id, reason, warning string) {
		if lane := lanes[id]; lane != nil {
			lane.cancel()
			delete(lanes, id)
			delete(queues, id)
			delete(ready, id)
			if stream != nil {
				stream.Drop(id, reason)
			}
			v.update(func(s *VoiceState) { s.Warning = warning })
			setLive()
			launch()
		}
	}
	// Retain every lane handle for cleanup, including lanes removed from the
	// live set after a partial-source failure.
	all := make([]*voiceLane, 0, len(lanes))
	for _, lane := range lanes {
		all = append(all, lane)
	}
	defer func() {
		v.cancel()
		for _, lane := range all {
			lane.cancel()
		}
		for _, lane := range all {
			<-lane.done
		}
	}()
	drain := func() error {
		for len(lanes) > 0 {
			for id := range lanes {
				if _, ok := queues[id][nextFrame]; !ok {
					return nil
				}
			}
			group := voiceFrames{frames: map[string][]byte{}}
			for id := range lanes {
				frame := queues[id][nextFrame]
				delete(queues[id], nextFrame)
				group.frames[id] = frame.bytes
				group.wake = group.wake || frame.wake
				group.speech = group.speech || frame.speech
			}
			nextFrame++
			if err := consume(group); err != nil {
				return err
			}
		}
		return nil
	}
	lease := time.NewTimer(time.Until(time.UnixMilli(v.expires.Load())))
	defer lease.Stop()
	for {
		if v.draining.Load() && stream == nil && !finishing {
			return
		}
		select {
		case <-v.ctx.Done():
			return
		case <-v.renew:
			if !lease.Stop() {
				select {
				case <-lease.C:
				default:
				}
			}
			lease.Reset(time.Until(time.UnixMilli(v.expires.Load())))
		case <-lease.C:
			if v.draining.Load() && (stream != nil || finishing) {
				continue
			}
			v.update(func(s *VoiceState) { *s = VoiceState{Phase: "disabled", Owned: true} })
			return
		case result := <-finished:
			if stream != nil {
				stream.Cancel()
			}
			stream = nil
			frames = 0
			finishing = false
			if result.err != nil {
				v.update(func(s *VoiceState) { s.Error = result.err.Error() })
			} else {
				failures := []string{}
				for _, record := range result.result.Transcriptions {
					if record.Error != "" {
						failures = append(failures, record.Label+": "+record.Error)
					}
				}
				v.mu.Lock()
				if len(failures) > 0 {
					v.state.Warning = strings.Join(failures, "; ")
				}
				if result.result.Text != "" {
					records := result.result.Transcriptions
					if len(records) == 1 && len(failures) == 0 {
						records = nil
					}
					delivery := VoiceDelivery{Target: v.target, UtteranceID: result.utterance, Text: result.result.Text, Transcriptions: records}
					retained := false
					if v.r.config.VoiceDelivery != nil {
						if err := v.r.config.VoiceDelivery(delivery); err == nil {
							retained = true
						} else {
							v.state.Warning = "Transcript storage needs recovery: " + err.Error()
						}
					}
					if !retained {
						v.r.mu.Lock()
						v.r.voiceDeliveries = append(v.r.voiceDeliveries, delivery)
						v.r.mu.Unlock()
					}
				}
				v.mu.Unlock()
			}
			if v.target.Mode == "always-on" {
				cooldown = time.Time{}
			} else {
				cooldown = time.Now().Add(1500 * time.Millisecond)
			}
			v.update(func(s *VoiceState) {
				s.Phase = "listening"
				if s.Error != "" {
					s.Phase = "error"
				} else {
					s.Partial = ""
				}
				s.WakeDetected = false
			})
			for len(backlog) > 0 && !finishing {
				next := backlog[0]
				backlog = backlog[1:]
				if err := consume(next); err != nil {
					v.fail(err)
					return
				}
			}
		case event := <-events:
			if lanes[event.id] == nil {
				continue
			}
			if event.err != nil {
				label := event.id
				for _, mic := range microphones {
					if mic.ID == event.id {
						label = mic.Label
						break
					}
				}
				drop(event.id, "Microphone disconnected", label+" disconnected; listening uses the remaining selected microphones.")
			} else if event.ready {
				ready[event.id] = true
				launch()
			} else if event.frame != nil {
				queues[event.id][event.index] = *event.frame
				if len(queues[event.id]) >= 64 {
					for id := range lanes {
						if _, ok := queues[id][nextFrame]; !ok {
							drop(id, "Microphone stopped delivering audio", "A selected microphone stopped delivering audio; listening uses the remaining microphones.")
						}
					}
				}
			}
			if len(lanes) == 0 {
				v.fail(errors.New("The microphones or CPU wake detector disconnected. Check Settings and re-enable listening."))
				return
			}
			if err := drain(); err != nil {
				v.fail(err)
				return
			}
		}
	}
}
