package domains

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func readDisplayConfiguration(root string) (*j.Object, error) {
	data, err := storage.ReadRegularFile(filepath.Join(root, "shared", "phone-display.json"))
	if err != nil {
		return nil, errors.New("Clara's phone display is not configured. Read phone-display.md.")
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, errors.New("Clara's phone display is not configured. Read phone-display.md.")
	}
	config := objectValue(value)
	address, ok := config.Get("url").(string)
	if !ok || len(j.CodeUnits(stringValue(config.Get("token")))) < 32 {
		return nil, errors.New("Invalid phone display configuration")
	}
	u, err := url.Parse(address)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return nil, errors.New("Invalid phone display URL")
	}
	return config.Copy().Merge(j.New("url", strings.TrimSuffix(address, "/"))), nil
}

func phoneSpeechRequest(ctx context.Context, config *j.Object, path string, body io.Reader) (*j.Object, error) {
	method := "GET"
	if body != nil {
		method = "POST"
	}
	request, err := http.NewRequestWithContext(ctx, method, stringValue(config.Get("url"))+path, body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+stringValue(config.Get("token")))
	if body != nil {
		request.Header.Set("Content-Type", "audio/L16")
		request.Header.Set("X-Sample-Rate", "24000")
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 1024*1024))
	if err != nil {
		return nil, err
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	result := objectValue(value)
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message := stringValue(result.Get("error"))
		if message == "" {
			message = fmt.Sprintf("Phone display HTTP %d", response.StatusCode)
		}
		return nil, errors.New(message)
	}
	return result, nil
}

// PCM travels directly from the existing native audio runtime to the phone.
// A failed/disconnected destination cancels generation; neither side is replayed.
func (p *ExecutionProvider) displaySpeech(ctx context.Context, effect *j.Object) *j.Object {
	config, err := readDisplayConfiguration(filepath.Dir(p.templates))
	if err != nil {
		return physicalFailure(err)
	}
	statusCtx, stop := context.WithTimeout(ctx, 3*time.Second)
	status, err := phoneSpeechRequest(statusCtx, config, "/status", nil)
	stop()
	if err != nil || status.Get("online") != true {
		return physicalFailure(errors.New("Phone display is offline"))
	}
	if status.Get("availability") == "quiet" {
		return physicalFailure(errors.New("The phone is set to Quiet; speech was not played"))
	}
	ctx, cancel := context.WithTimeout(ctx, 900*time.Second)
	defer cancel()
	reader, writer := io.Pipe()
	defer reader.Close()
	finished := make(chan struct{})
	var metadata *j.Object
	var generationError error
	go func() {
		defer close(finished)
		metadata, generationError = p.audio.Stream(ctx, effect.Copy().Merge(j.New("input", speechPlaybackInput(objectValue(effect.Get("speech")), objectValue(effect.Get("controls"))))), "pcm", writer)
		_ = writer.CloseWithError(generationError)
	}()
	_, err = phoneSpeechRequest(ctx, config, "/audio", reader)
	cancel()
	_ = reader.Close()
	<-finished
	if err == nil {
		err = generationError
	}
	if err != nil {
		return physicalFailure(err)
	}
	if metadata == nil || len(metadata.Keys()) == 0 {
		return physicalFailure(errors.New("Phone speech ended without a generation receipt"))
	}
	return j.New("value", metadata.Copy().Merge(j.New("output", "phone")))
}
