package host

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	transcription "github.com/aristath/go-audio-transcription"
	j "github.com/aristath/go-storage/jsonvalue"
)

type microphone struct {
	Device
	BackendIndex int
}
type pairedStream struct {
	device microphone
	stream *Recognition
}
type pairedRecognition struct {
	mu                 sync.Mutex
	streams            []pairedStream
	previews, failures map[string]string
	phrase             string
}
type pairedResult struct {
	Text           string               `json:"text"`
	Transcriptions []VoiceTranscription `json:"transcriptions"`
}

func openPaired(ctx context.Context, config transcription.Config, devices []microphone, phrase string, partial func(string)) (*pairedRecognition, error) {
	if len(devices) > len(config.StreamingBaseURLs) {
		return nil, fmt.Errorf("Only %d microphone transcription instances are configured", len(config.StreamingBaseURLs))
	}
	for _, device := range devices {
		if device.BackendIndex < 0 || device.BackendIndex >= len(config.StreamingBaseURLs) {
			return nil, fmt.Errorf("Only %d microphone transcription instances are configured", len(config.StreamingBaseURLs))
		}
	}
	p := &pairedRecognition{phrase: phrase, previews: map[string]string{}, failures: map[string]string{}}
	for _, device := range devices {
		stream := OpenRecognition(ctx, config, config.StreamingBaseURLs[device.BackendIndex], nil, func(event RecognitionEvent) {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.previews[device.ID] = p.clean(event.Text)
			if partial == nil {
				return
			}
			if len(devices) == 1 {
				partial(p.previews[device.ID])
				return
			}
			parts := make([]string, len(devices))
			for i, mic := range devices {
				preview, exists := p.previews[mic.ID]
				if !exists {
					preview = "…"
				}
				parts[i] = mic.Label + ": " + preview
			}
			partial(strings.Join(parts, "\n"))
		})
		p.streams = append(p.streams, pairedStream{device, stream})
	}
	return p, nil
}
func (p *pairedRecognition) clean(value string) string {
	if p.phrase != "" {
		return stripWakePhrase(value, p.phrase)
	}
	return j.Trim(value)
}
func (p *pairedRecognition) Write(frames map[string][]byte) {
	for _, s := range p.streams {
		p.mu.Lock()
		failed := p.failures[s.device.ID] != ""
		p.mu.Unlock()
		if frame := frames[s.device.ID]; !failed && frame != nil {
			s.stream.Write(frame)
		}
	}
}
func (p *pairedRecognition) Drop(id, reason string) {
	p.mu.Lock()
	p.failures[id] = reason
	p.mu.Unlock()
	for _, s := range p.streams {
		if s.device.ID == id {
			s.stream.Cancel()
		}
	}
}
func (p *pairedRecognition) Cancel() {
	for _, s := range p.streams {
		s.stream.Cancel()
	}
}
func (p *pairedRecognition) Finish() (pairedResult, error) {
	records := make([]VoiceTranscription, len(p.streams))
	var pending sync.WaitGroup
	for i, s := range p.streams {
		pending.Add(1)
		go func() {
			defer pending.Done()
			record := VoiceTranscription{DeviceID: s.device.ID, Label: s.device.Label}
			p.mu.Lock()
			failure := p.failures[s.device.ID]
			p.mu.Unlock()
			if failure != "" {
				record.Error = failure
			} else {
				result, err := s.stream.Finish()
				if err != nil {
					record.Error = err.Error()
				} else {
					record.Text = p.clean(result.Text)
				}
			}
			records[i] = record
		}()
	}
	pending.Wait()
	allFailed := len(records) > 0
	messages := []string{}
	for _, record := range records {
		if record.Error == "" {
			allFailed = false
		} else {
			messages = append(messages, record.Label+": "+record.Error)
		}
	}
	if allFailed {
		if len(records) == 1 {
			return pairedResult{}, errors.New(records[0].Error)
		}
		return pairedResult{}, errors.New(strings.Join(messages, "; "))
	}
	return pairedResult{Text: combinedTranscript(records), Transcriptions: records}, nil
}
