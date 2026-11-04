package host

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/coder/websocket"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"
)

type RecognitionEvent struct {
	Type       string  `json:"type"`
	Text       string  `json:"text"`
	Language   *string `json:"language"`
	DurationMS float64 `json:"durationMs"`
	Model      string  `json:"model"`
}

// Recognition accepts captured PCM without delaying the microphone on network
// I/O. The existing configured byte safeguards bound both pending and total PCM.
type Recognition struct {
	ctx                                   context.Context
	cancel                                context.CancelFunc
	config                                transcription.Config
	mu                                    sync.Mutex
	conn                                  *websocket.Conn
	queue                                 [][]byte
	queued, total                         int64
	ready, finishing, finishSent, settled bool
	wake                                  chan struct{}
	done                                  chan struct{}
	final                                 RecognitionEvent
	err                                   error
	partial                               func(RecognitionEvent)
}

func OpenRecognition(ctx context.Context, config transcription.Config, endpoint string, options map[string]any, partial func(RecognitionEvent)) *Recognition {
	ctx, cancel := context.WithCancel(ctx)
	s := &Recognition{ctx: ctx, cancel: cancel, config: config, wake: make(chan struct{}, 1), done: make(chan struct{}), partial: partial}
	go s.run(endpoint, options)
	return s
}
func (s *Recognition) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}
func (s *Recognition) complete(final RecognitionEvent, err error) {
	s.mu.Lock()
	if s.settled {
		s.mu.Unlock()
		return
	}
	s.settled = true
	s.final = final
	s.err = err
	s.queue = nil
	s.queued = 0
	conn := s.conn
	close(s.done)
	s.mu.Unlock()
	s.cancel()
	s.signal()
	if conn != nil {
		_ = conn.CloseNow()
	}
}
func (s *Recognition) fail(message string) { s.complete(RecognitionEvent{}, errors.New(message)) }
func (s *Recognition) Cancel()             { s.fail("Streaming transcription cancelled") }
func (s *Recognition) Write(frame []byte) {
	s.mu.Lock()
	if s.settled || s.finishing {
		s.mu.Unlock()
		return
	}
	if len(frame) == 0 || len(frame)%2 != 0 || int64(len(frame)) > s.config.Limits.MaxPendingAudioBytes {
		s.mu.Unlock()
		s.fail("Invalid microphone PCM")
		return
	}
	s.total += int64(len(frame))
	if s.total > s.config.Limits.MaxAudioBytes {
		s.mu.Unlock()
		s.fail("Streaming recording exceeds configured byte limit")
		return
	}
	if s.queued+int64(len(frame)) > s.config.Limits.MaxPendingAudioBytes {
		ready := s.ready
		s.mu.Unlock()
		if ready {
			s.fail("Streaming transcription cannot keep up with the microphone")
		} else {
			s.fail("Streaming recognition exceeds configured audio buffer")
		}
		return
	}
	s.queue = append(s.queue, append([]byte(nil), frame...))
	s.queued += int64(len(frame))
	s.mu.Unlock()
	s.signal()
}
func (s *Recognition) Finish() (RecognitionEvent, error) {
	s.mu.Lock()
	s.finishing = true
	s.mu.Unlock()
	s.signal()
	select {
	case <-s.done:
	case <-s.ctx.Done():
		s.fail("Streaming transcription cancelled")
		<-s.done
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.final, s.err
}
func (s *Recognition) run(endpoint string, options map[string]any) {
	u, err := url.Parse(strings.TrimRight(endpoint, "/") + "/v1/asr/stream")
	if err != nil {
		s.fail("Streaming recognition is unavailable or busy")
		return
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	handshake, cancel := context.WithTimeout(s.ctx, time.Duration(s.config.Limits.MetadataTimeoutSeconds)*time.Second)
	transport := &http.Transport{}
	defer transport.CloseIdleConnections()
	conn, _, err := websocket.Dial(handshake, u.String(), &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}})
	cancel()
	if err != nil {
		s.fail("Streaming recognition is unavailable or busy")
		return
	}
	conn.SetReadLimit(s.config.Limits.MaxResponseBytes)
	s.mu.Lock()
	if s.settled {
		s.mu.Unlock()
		_ = conn.CloseNow()
		return
	}
	s.conn = conn
	s.mu.Unlock()
	defer conn.CloseNow()
	header := map[string]any{}
	for key, value := range options {
		header[key] = value
	}
	header["chunk_seconds"] = 1.0
	data, err := json.Marshal(header)
	if err != nil || conn.Write(s.ctx, websocket.MessageText, data) != nil {
		s.fail("Streaming transcription disconnected")
		return
	}
	go s.writeLoop(conn)
	parts := strings.Split(s.config.Model, "/")
	model := parts[len(parts)-1]
	for {
		kind, data, err := conn.Read(s.ctx)
		if err != nil {
			if s.ctx.Err() != nil {
				s.fail("Streaming transcription cancelled")
			} else {
				s.fail("Streaming recognition disconnected or busy")
			}
			return
		}
		if kind != websocket.MessageText {
			s.fail("Unexpected ASR response")
			return
		}
		value, err := decode(data)
		event := object(value)
		if err != nil || event == nil {
			s.fail("Invalid ASR response")
			return
		}
		s.mu.Lock()
		ready, finishing := s.ready, s.finishing
		s.mu.Unlock()
		switch event.Get("type") {
		case "ready":
			if ready || event.Get("model") != model {
				s.fail("Invalid ASR readiness")
				return
			}
			s.mu.Lock()
			s.ready = true
			s.mu.Unlock()
			s.signal()
			continue
		case "error":
			s.fail("Streaming recognition failed; the recording can be retried")
			return
		}
		duration, valid := number(event.Get("durationMs"))
		eventText, textOK := event.Get("text").(string)
		lang, languageOK := event.Get("language").(string)
		if !ready || (event.Get("type") != "partial" && event.Get("type") != "final") || !textOK || !valid || duration <= 0 || duration > float64(s.config.Limits.MaxAudioBytes)/32+1 || event.Get("model") != model || (event.Get("language") != nil && !languageOK) {
			s.fail("Invalid ASR transcript")
			return
		}
		var language *string
		if languageOK {
			language = &lang
		}
		result := RecognitionEvent{Type: text(event.Get("type")), Text: eventText, Language: language, DurationMS: duration, Model: model}
		if result.Type == "partial" {
			if s.partial != nil {
				s.partial(result)
			}
			continue
		}
		if !finishing {
			s.fail("Unexpected ASR final transcript")
			return
		}
		s.complete(result, nil)
		return
	}
}
func (s *Recognition) writeLoop(conn *websocket.Conn) {
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.wake:
		}
		for {
			s.mu.Lock()
			if s.settled || !s.ready {
				s.mu.Unlock()
				break
			}
			var frame []byte
			if len(s.queue) > 0 {
				frame = s.queue[0]
				s.queue[0] = nil
				s.queue = s.queue[1:]
			}
			finish := frame == nil && s.finishing && !s.finishSent
			if finish {
				s.finishSent = true
			}
			s.mu.Unlock()
			if frame == nil && !finish {
				break
			}
			kind, data := websocket.MessageBinary, frame
			if finish {
				kind, data = websocket.MessageText, []byte(`{"type":"finish"}`)
			}
			if err := conn.Write(s.ctx, kind, data); err != nil {
				s.fail("Streaming transcription disconnected")
				return
			}
			if frame != nil {
				s.mu.Lock()
				if !s.settled {
					s.queued -= int64(len(frame))
				}
				s.mu.Unlock()
			}
		}
	}
}

var wordsPattern = regexp.MustCompile(`[+-]?\p{N}+(?:[.,:/-]\p{N}+)*|[\p{L}\p{M}]+(?:['-][\p{L}\p{M}]+)*`)

func transcriptWords(value string) string {
	value = cases.Lower(language.Und).String(norm.NFKC.String(value))
	return strings.Join(wordsPattern.FindAllString(strings.ReplaceAll(value, "’", "'"), -1), " ")
}
func stripWakePhrase(value, phrase string) string {
	const whitespace = `\s\v\pZ\x{feff}` // ASCII whitespace, Unicode separators and BOM.
	parts := strings.FieldsFunc(phrase, func(r rune) bool { return j.Trim(string(r)) == "" })
	for i := range parts {
		parts[i] = regexp.QuoteMeta(parts[i])
	}
	pattern := regexp.MustCompile(`(?i)^` + strings.Join(parts, `[`+whitespace+`]+`) + `(?:$|[` + whitespace + `,.!?:;]+)`)
	return j.Trim(pattern.ReplaceAllString(j.Trim(value), ""))
}

type VoiceTranscription struct {
	DeviceID string `json:"deviceId"`
	Label    string `json:"label"`
	Text     string `json:"text"`
	Error    string `json:"error,omitempty"`
}

func combinedTranscript(records []VoiceTranscription) string {
	var spoken []VoiceTranscription
	for _, record := range records {
		if record.Error == "" && j.Trim(record.Text) != "" {
			spoken = append(spoken, record)
		}
	}
	if len(spoken) == 0 {
		return ""
	}
	first, same := transcriptWords(spoken[0].Text), true
	for _, record := range spoken[1:] {
		if transcriptWords(record.Text) != first {
			same = false
			break
		}
	}
	if same {
		return j.Trim(spoken[0].Text)
	}
	parts := make([]string, len(spoken))
	for i, record := range spoken {
		parts[i] = record.Label + ": " + j.Trim(record.Text)
	}
	return "Alternative microphone transcriptions of the same spoken message:\n\n" + strings.Join(parts, "\n\n")
}
func recognitionLanguageCode(value *string) *string {
	if value == nil {
		return nil
	}
	codes := map[string]string{"chinese": "zh", "english": "en", "cantonese": "yue", "arabic": "ar", "german": "de", "french": "fr", "spanish": "es", "portuguese": "pt", "indonesian": "id", "italian": "it", "korean": "ko", "russian": "ru", "thai": "th", "vietnamese": "vi", "japanese": "ja", "turkish": "tr", "hindi": "hi", "malay": "ms", "dutch": "nl", "swedish": "sv", "danish": "da", "finnish": "fi", "polish": "pl", "czech": "cs", "filipino": "fil", "persian": "fa", "greek": "el", "hungarian": "hu", "macedonian": "mk", "romanian": "ro"}
	code, ok := codes[strings.ToLower(*value)]
	if !ok {
		return nil
	}
	return &code
}
func streamTranscript(event RecognitionEvent) any {
	text := j.Trim(event.Text)
	status := "no_speech"
	segments := []any{}
	if text != "" {
		status = "complete"
		segments = append(segments, map[string]any{"startMs": 0, "endMs": event.DurationMS, "text": text})
	}
	return map[string]any{"transcript": text, "language": recognitionLanguageCode(event.Language), "durationMs": event.DurationMS, "transcriptionModel": event.Model, "transcriptionStatus": status, "segments": segments}
}
