package domains

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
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

func (p *ExecutionProvider) displayConfiguration() (*j.Object, error) {
	root := filepath.Dir(p.templates)
	var source applicationSource
	if observed := objectValue(p.observations.observe(nil).Get("source")); observed != nil {
		if err := decode(observed, &source); err != nil {
			return nil, err
		}
	} else {
		identity, err := storage.SnapshotDirectory(root)
		if err != nil {
			return nil, err
		}
		source.DirectoryIdentity = *identity
	}
	if source.Path != root {
		return nil, errors.New("Original phone configuration source is required")
	}
	if err := source.Check(); err != nil {
		return nil, err
	}
	if source.Shared == nil {
		identity, err := storage.SnapshotDirectory(filepath.Join(root, "shared"))
		if err != nil {
			return nil, err
		}
		source.Shared = identity
	}
	// Keep the first observed identity if another native caller raced this read.
	observed := p.observations.observe(j.New("source", wireObject(source)))
	if err := decode(observed.Get("source"), &source); err != nil {
		return nil, err
	}
	if source.Shared.Path != filepath.Join(root, "shared") {
		return nil, errors.New("Original phone configuration source is required")
	}
	if err := source.Shared.Check(); err != nil {
		return nil, err
	}
	return readDisplayConfiguration(root)
}

func phoneSpeechRequest(ctx context.Context, config *j.Object, path string, body io.Reader) (*j.Object, error) {
	method := "GET"
	if body != nil {
		method = "POST"
	}
	headers := make(http.Header)
	if body != nil {
		headers.Set("Content-Type", "audio/L16")
		headers.Set("X-Sample-Rate", "24000")
	}
	return phoneRequest(ctx, config, method, path, body, headers)
}

func phoneRequest(ctx context.Context, config *j.Object, method, path string, body io.Reader, headers http.Header) (*j.Object, error) {
	request, err := http.NewRequestWithContext(ctx, method, stringValue(config.Get("url"))+path, body)
	if err != nil {
		return nil, err
	}
	request.Header = headers
	request.Header.Set("Authorization", "Bearer "+stringValue(config.Get("token")))
	if size := headers.Get("Content-Length"); size != "" {
		request.ContentLength, err = strconv.ParseInt(size, 10, 64)
		if err != nil {
			return nil, err
		}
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
		message := j.String(result.Get("error"))
		if !result.Has("error") {
			message = fmt.Sprintf("Phone display HTTP %d", response.StatusCode)
		}
		return nil, errors.New(message)
	}
	if result == nil {
		return nil, errors.New("Phone display returned an invalid response")
	}
	return result, nil
}

// PCM travels directly from the existing native audio runtime to the phone.
// A failed/disconnected destination cancels generation; neither side is replayed.
func (p *ExecutionProvider) displaySpeech(ctx context.Context, effect *j.Object) *j.Object {
	config, err := p.displayConfiguration()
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
		reply := physicalFailure(err)
		objectValue(reply.Get("failure")).Set("outcomeUnknown", true)
		return reply
	}
	if metadata == nil || len(metadata.Keys()) == 0 {
		return physicalFailure(errors.New("Phone speech ended without a generation receipt"))
	}
	return j.New("value", metadata.Copy().Merge(j.New("output", "phone")))
}
