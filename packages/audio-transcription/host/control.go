package host

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	j "github.com/aristath/go-storage/jsonvalue"
)

func serviceRequest(ctx context.Context, timeout time.Duration, method, url string, input any) (*http.Response, func(), error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	var body io.Reader
	if input != nil || method == http.MethodPost {
		data, err := json.Marshal(input)
		if err != nil {
			cancel()
			return nil, func() {}, err
		}
		body = bytes.NewReader(data)
	}
	q, err := http.NewRequestWithContext(ctx, method, url, body)
	if err != nil {
		cancel()
		return nil, func() {}, err
	}
	if input != nil || method == http.MethodPost {
		q.Header.Set("Content-Type", "application/json")
	}
	transport := &http.Transport{}
	response, err := (&http.Client{Transport: transport}).Do(q)
	close := func() {
		if response != nil {
			_ = response.Body.Close()
		}
		cancel()
		transport.CloseIdleConnections()
	}
	return response, close, err
}
func speechControlError(response *http.Response, label string) error {
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(response.Body, 2000))
	return fmt.Errorf("%s HTTP %d: %s", label, response.StatusCode, prefix(string(body), 500))
}
func (r *Runtime) SpeechVoices(ctx context.Context) (any, error) {
	response, close, err := serviceRequest(ctx, 10*time.Second, "GET", strings.TrimRight(r.config.SpeechURL, "/")+"/v1/voices", nil)
	defer close()
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("Speech backend HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}
	return decode(data)
}
func (r *Runtime) PrepareSpeech(ctx context.Context, input any) (any, error) {
	response, close, err := serviceRequest(ctx, 15*time.Second, "POST", strings.TrimRight(r.config.SpeechURL, "/")+"/v1/audio/speech/prepare", input)
	defer close()
	if err != nil {
		return nil, err
	}
	if err = speechControlError(response, "Speech preparation"); err != nil {
		return nil, err
	}
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}
	value, err := decode(data)
	if err != nil {
		return nil, err
	}
	prepared := object(object(value).Get("input"))
	if prepared == nil {
		return nil, errors.New("Invalid speech preparation")
	}
	if _, ok := prepared.Get("input").(string); !ok {
		return nil, errors.New("Invalid speech preparation")
	}
	return prepared, nil
}
func (r *Runtime) SpeechClonePrompt(ctx context.Context, input any) ([]byte, error) {
	response, close, err := serviceRequest(ctx, 600*time.Second, "POST", strings.TrimRight(r.config.SpeechURL, "/")+"/v1/voice-clone-prompt", input)
	defer close()
	if err != nil {
		return nil, err
	}
	if err = speechControlError(response, "Speech clone prompt"); err != nil {
		return nil, err
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), "application/json") {
		return nil, errors.New("Unexpected clone prompt format")
	}
	if response.StatusCode == http.StatusNoContent || response.StatusCode == http.StatusResetContent {
		return nil, errors.New("Missing clone prompt")
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 1024*1024+1))
	if err != nil {
		return nil, err
	}
	if len(data) > 1024*1024 {
		return nil, errors.New("Clone prompt exceeds 1 MiB")
	}
	return data, nil
}
func (r *Runtime) RecognitionStatus(ctx context.Context) (any, error) {
	config, err := transcription.ReadConfig(r.config.AudioConfigPath)
	if err != nil {
		return nil, err
	}
	if config.BaseURL == "" || config.Model == "" || config.Limits.MaxResponseBytes <= 0 || config.Limits.MetadataTimeoutSeconds <= 0 {
		return nil, errors.New("Audio metadata requires baseURL, model and positive response/timeout safeguards")
	}
	response, close, err := serviceRequest(ctx, time.Duration(config.Limits.MetadataTimeoutSeconds)*time.Second, "GET", strings.TrimRight(config.BaseURL, "/")+"/v1/asr", nil)
	defer close()
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, config.Limits.MaxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > config.Limits.MaxResponseBytes {
		return nil, errors.New("ASR response exceeds configured byte limit")
	}
	if response.StatusCode == 409 {
		return nil, errors.New("Recognition is busy with another transcription. Wait before trying again.")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("ASR backend HTTP %d", response.StatusCode)
	}
	if !strings.HasPrefix(response.Header.Get("Content-Type"), "application/json") {
		return nil, errors.New("Unexpected ASR response format")
	}
	v, err := decode(data)
	if err != nil {
		return nil, err
	}
	value := object(v)
	if _, ok := value.Get("ok").(bool); !ok {
		return nil, errors.New("Invalid ASR metadata")
	}
	if _, ok := value.Get("languages").([]any); !ok {
		return nil, errors.New("Invalid ASR metadata")
	}
	models := object(value.Get("models"))
	if _, ok := models.Get("revision").(string); !ok {
		return nil, errors.New("Invalid ASR metadata")
	}
	if models.Get("repo") != config.Model {
		return nil, fmt.Errorf("Configured model %s is not loaded; restart ASR", config.Model)
	}
	return value, nil
}

// The configuration envelope is produced from Core's existing config files.
// Normalize equivalent numbers here before keeping one immutable host config.
func RequestConfig(q *j.Object) Config {
	c := object(q.Get("config"))
	timeout, _ := number(c.Get("speechTimeoutMs"))
	return Config{AudioConfigPath: text(c.Get("audioConfigPath")), AppRoot: text(c.Get("appRoot")), WakeRoot: text(c.Get("wakeRoot")), SpeechURL: text(c.Get("speechURL")), SpeechTimeoutMS: int64(timeout), FFmpeg: text(c.Get("ffmpeg"))}
}
