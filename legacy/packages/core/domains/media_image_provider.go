package domains

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/sys/unix"
)

// The image application owns jobs and files. Clara retains this private client
// configuration and permission-checked references, never an execution backend.
type imageProvider struct{ baseURL, token, characterID string }

func (h *Handler) imageProvider() (*imageProvider, error) {
	return readImageProvider(h.root)
}

func readImageProvider(root string) (*imageProvider, error) {
	data, err := storage.ReadRegularFile(filepath.Join(root, "shared", "image-app.json"))
	if err != nil {
		return nil, fmt.Errorf("Configure the image application in shared/image-app.json: %w", err)
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, errors.New("Repair the private image application client configuration")
	}
	config := objectValue(value)
	base := strings.TrimRight(stringValue(config.Get("baseUrl")), "/")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, errors.New("Configure an HTTP(S) image application address without credentials, query or fragment")
	}
	token := stringValue(config.Get("token"))
	if token == "" {
		return nil, errors.New("Configure a private image application API token")
	}
	return &imageProvider{baseURL: base, token: token, characterID: stringValue(config.Get("characterId"))}, nil
}

var imageHTTPClient = &http.Client{Transport: func() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ResponseHeaderTimeout = 30 * time.Second
	return transport
}(), CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (p *imageProvider) request(ctx context.Context, method, path, contentType string, body io.Reader, headers http.Header) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, method, p.baseURL+path, body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+p.token)
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	for _, name := range []string{"Range", "If-Range"} {
		if v := headers.Get(name); v != "" {
			request.Header.Set(name, v)
		}
	}
	return imageHTTPClient.Do(request)
}
func (p *imageProvider) json(ctx context.Context, method, path string, input any) (*j.Object, int, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var body io.Reader
	if input != nil {
		body = bytes.NewReader(j.Encode(input))
	}
	response, err := p.request(ctx, method, path, "application/json", body, nil)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 8<<20+1))
	if err != nil {
		return nil, response.StatusCode, err
	}
	if len(raw) > 8<<20 {
		return nil, response.StatusCode, errors.New("Image application response exceeds its metadata limit")
	}
	value, err := j.Decode(raw)
	if err != nil {
		return nil, response.StatusCode, errors.New("The image application returned an unreadable receipt; inspect accepted work before retrying")
	}
	object := objectValue(value)
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message := stringValue(object.Get("error"))
		if message == "" {
			message = "Image application request failed"
		}
		return object, response.StatusCode, fmt.Errorf("%s (HTTP %d)", message, response.StatusCode)
	}
	if object == nil {
		return nil, response.StatusCode, errors.New("The image application returned an unexpected response")
	}
	return object, response.StatusCode, nil
}
func imageJobPath(id string) (string, error) {
	if !videoJobID.MatchString(id) {
		return "", errors.New("Invalid image application job ID")
	}
	return "/api/jobs/" + id, nil
}
func (p *imageProvider) status(ctx context.Context, id string) (*j.Object, error) {
	path, err := imageJobPath(id)
	if err != nil {
		return nil, err
	}
	job, status, err := p.json(ctx, http.MethodGet, path, nil)
	if status == 404 {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if job.Get("id") != id {
		return nil, errors.New("The image application returned another job's receipt")
	}
	return job, nil
}

func (h *Handler) openImageAppSource(ctx context.Context, record media.Record) (*os.File, error) {
	provider, err := h.imageProvider()
	if err != nil {
		return nil, err
	}
	return provider.openSource(ctx, record)
}

func (provider *imageProvider) openSource(ctx context.Context, record media.Record) (*os.File, error) {
	ref, _ := record["imageApp"].(media.Record)
	if ref == nil {
		if r, ok := record["imageApp"].(map[string]any); ok {
			ref = media.Record(r)
		}
	}
	path, err := imageJobPath(stringValue(ref["jobId"]))
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	response, err := provider.request(ctx, http.MethodGet, path+"/image", "", nil, nil)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return nil, fmt.Errorf("Image application source is unavailable (HTTP %d)", response.StatusCode)
	}
	size := int64(contextNumber(orderedMedia(record["sizeBytes"])))
	if size <= 0 || size > 512<<20 {
		return nil, errors.New("The image reference has an invalid retained size")
	}
	descriptor, err := unix.MemfdCreate("image-source", unix.MFD_CLOEXEC|unix.MFD_ALLOW_SEALING)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(descriptor), "image-source")
	success := false
	defer func() {
		if !success {
			file.Close()
		}
	}()
	digest := sha256.New()
	count, err := io.Copy(io.MultiWriter(file, digest), io.LimitReader(response.Body, size+1))
	if err != nil {
		return nil, err
	}
	if count != size || fmt.Sprintf("%x", digest.Sum(nil)) != record["sha256"] {
		return nil, errors.New("The app-owned image differs from its retained identity")
	}
	if _, err = file.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	if _, err = unix.FcntlInt(file.Fd(), unix.F_ADD_SEALS, unix.F_SEAL_SEAL|unix.F_SEAL_SHRINK|unix.F_SEAL_GROW|unix.F_SEAL_WRITE); err != nil {
		return nil, err
	}
	success = true
	return file, nil
}

func (h *Handler) streamImageApp(w http.ResponseWriter, r *http.Request, reference media.Record, asset media.Record, download bool) error {
	path, err := imageJobPath(stringValue(reference["jobId"]))
	if err != nil {
		return err
	}
	provider, err := h.imageProvider()
	if err != nil {
		return err
	}
	response, err := provider.request(r.Context(), http.MethodGet, path+"/image", "", nil, r.Header)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK && response.StatusCode != http.StatusPartialContent && response.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		return failure{503, "The image application could not serve this image"}
	}
	for _, name := range []string{"Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified"} {
		if value := response.Header.Get(name); value != "" {
			w.Header().Set(name, value)
		}
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "private, max-age=3600")
	if download {
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", stringValue(asset["filename"])))
	}
	w.WriteHeader(response.StatusCode)
	if _, err = io.Copy(w, response.Body); err != nil {
		panic(http.ErrAbortHandler)
	}
	return nil
}
