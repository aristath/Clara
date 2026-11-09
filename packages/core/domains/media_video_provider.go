package domains

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

const maxVideoRequestBytes = 512 * 1024 * 1024

var videoJobID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,100}$`)

// API v3 owns idempotency under the frozen application job ID. An uncertain
// POST is observed under that same ID; this client never retries submission.
type videoProvider struct {
	baseURL    string
	releaseURL string
	models     *j.Object
}

func (h *Handler) videoProvider() (*videoProvider, error) {
	config, err := h.mediaRuntime()
	if err != nil {
		return nil, err
	}
	value, err := h.media.Run(media.Record{"op": "video-config"})
	if err != nil {
		return nil, err
	}
	services := objectValue(config.Get("services"))
	return &videoProvider{baseURL: strings.TrimSuffix(stringValue(services.Get("videoBaseUrl")), "/"), releaseURL: stringValue(services.Get("inferenceGpuReleaseUrl")), models: objectValue(wireObject(value).Get("models"))}, nil
}

func (p *videoProvider) request(ctx context.Context, path string, input *j.Object) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	method := http.MethodGet
	var content io.Reader
	if input != nil {
		method, content = http.MethodPost, bytes.NewReader(j.Encode(input))
	}
	request, err := http.NewRequestWithContext(ctx, method, p.baseURL+path, content)
	if err != nil {
		return 0, nil, err
	}
	if input != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return 0, nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	return response.StatusCode, data, err
}

func videoJobPath(id string) (string, error) {
	if !videoJobID.MatchString(id) {
		return "", errors.New("Invalid video job ID")
	}
	return "/jobs/" + id, nil
}

func parseVideoJob(data []byte, id string) (*j.Object, error) {
	value, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	job := objectValue(value)
	if job.Get("id") != id || !slices.Contains([]any{"queued", "running", "succeeded", "failed", "cancelled", "unknown"}, job.Get("status")) {
		return nil, errors.New("Video backend returned an invalid job receipt; do not submit a duplicate")
	}
	return job, nil
}

func (p *videoProvider) status(ctx context.Context, id string) (*j.Object, error) {
	path, err := videoJobPath(id)
	if err != nil {
		return nil, err
	}
	status, data, err := p.request(ctx, path, nil)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNotFound {
		return nil, nil
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("Video backend HTTP %d", status)
	}
	return parseVideoJob(data, id)
}

func (p *videoProvider) submit(ctx context.Context, input *j.Object, beforeSubmit func() error) (*j.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	id := stringValue(input.Get("id"))
	if _, err := videoJobPath(id); err != nil {
		return nil, err
	}
	status, data, err := p.request(ctx, "/health", nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("Video backend unavailable: HTTP %d", status)
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	health := objectValue(value)
	model := input.Get("model")
	if model == nil {
		model = "minimax-h3"
	}
	expected := objectValue(p.models.Get(stringValue(model)))
	actual := objectValue(objectValue(health.Get("models")).Get(stringValue(model)))
	if actual == nil && model == "minimax-h3" {
		actual = health
	}
	if expected == nil || actual.Get("model") != expected.Get("model") || actual.Get("encoder") != expected.Get("encoder") || health.Get("backend") != "CUDA ComfyUI" || actual.Get("ready") == false {
		return nil, fmt.Errorf("Video backend does not match the qualified %s CUDA ComfyUI runtime", j.String(model))
	}
	if objectValue(health.Get("capabilities")).Get("api_version") != float64(3) {
		return nil, errors.New("Video backend needs API version 3 before accepting these options; no job submitted")
	}
	if len(j.Encode(input)) > maxVideoRequestBytes {
		return nil, errors.New("Video request exceeds the backend's 512 MiB transport limit; use smaller reference files")
	}
	if beforeSubmit != nil {
		if err := beforeSubmit(); err != nil {
			return nil, err
		}
	}
	status, data, err = p.request(ctx, "/jobs", input)
	if err == nil && status >= 200 && status < 300 {
		var job *j.Object
		job, err = parseVideoJob(data, id)
		if err == nil {
			return job, nil
		}
	}
	if err != nil || status >= 500 {
		if err != nil && status >= 300 && status < 500 {
			return nil, err
		}
		return nil, &conversations.JobOutcomeUnknown{Err: fmt.Errorf("Video submission %s may have been accepted. Observe this same job ID before retrying.", id)}
	}
	return nil, fmt.Errorf("Video backend HTTP %d: %s", status, j.SliceUTF16(string(data), 0, 500))
}

func (p *videoProvider) releaseGPU(ctx context.Context) error {
	if p.releaseURL == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, p.releaseURL, nil)
	if err != nil {
		return err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("Could not release idle inference GPU backends (HTTP %d)", response.StatusCode)
	}
	return nil
}

func (p *videoProvider) cancel(ctx context.Context, id string) error {
	path, err := videoJobPath(id)
	if err != nil {
		return err
	}
	status, _, err := p.request(ctx, path+"/cancel", j.New())
	if err != nil {
		return &conversations.JobOutcomeUnknown{Err: err}
	}
	if status != http.StatusNotFound && (status < 200 || status >= 300) {
		return fmt.Errorf("Video cancellation HTTP %d", status)
	}
	return nil
}
