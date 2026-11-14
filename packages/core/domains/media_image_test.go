package domains

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

const imageRenderPixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="

type imageRenderFixture struct {
	x                                         *executionRuntime
	job                                       *j.Object
	mu                                        sync.Mutex
	rows                                      map[string]*j.Object
	uploads                                   map[string][]byte
	physical                                  map[string]*j.Object
	submits, links, displays, cancels         int
	referenceAliases, uploadCalls, imageReads int
	resolvedAdapters                          []any
	status, displayError                      string
	loseReply                                 bool
	rejectSubmission                          int
	upstream                                  *httptest.Server
}

func configureImageClient(t *testing.T, root, address string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "shared/image-app.json"), j.Encode(j.New("baseUrl", address, "token", "controlled-token")), 0600); err != nil {
		t.Fatal(err)
	}
}
func newImageRenderFixture(t *testing.T) *imageRenderFixture {
	t.Helper()
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Image API client invoked a model") })
	f := &imageRenderFixture{rows: map[string]*j.Object{}, uploads: map[string][]byte{}, physical: map[string]*j.Object{}, status: "succeeded"}
	f.upstream = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer controlled-token" {
			t.Error("Missing image API authorization")
			w.WriteHeader(401)
			return
		}
		reply := func(code int, value any) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			w.Write(j.Encode(value))
		}
		if r.Method == "GET" && r.URL.Path == "/api/capabilities" {
			reply(200, controlledImageCapabilities())
			return
		}
		path := strings.TrimPrefix(r.URL.Path, "/api/jobs/")
		parts := strings.Split(path, "/")
		if r.Method == "POST" && r.URL.Path == "/api/jobs" {
			if f.rejectSubmission != 0 {
				status := f.rejectSubmission
				f.rejectSubmission = 0
				reply(status, j.New("error", "Controlled admission rejection"))
				return
			}
			data, _ := io.ReadAll(r.Body)
			raw, err := j.Decode(data)
			if err != nil {
				t.Error(err)
				return
			}
			request := objectValue(raw)
			id := stringValue(request.Get("requestId"))
			if f.rows[id] != nil {
				reply(200, f.rows[id])
				return
			}
			f.submits++
			pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
			row := j.New("id", id, "requestHash", "frozen", "request", request, "status", f.status, "resolved", j.New("prompt", "Resolved scene", "modelId", "drawing", "model", "drawing.safetensors", "settings", j.New("seed", 42, "width", 1, "height", 1, "steps", 8), "adapters", f.resolvedAdapters, "references", []any{}), "output", j.New("sha256", fmt.Sprintf("%x", sha256.Sum256(pixels)), "size", len(pixels)))
			f.rows[id] = row
			if f.loseReply {
				f.loseReply = false
				conn, _, _ := w.(http.Hijacker).Hijack()
				conn.Close()
				return
			}
			reply(202, row)
			return
		}
		if r.Method == "POST" && len(parts) == 2 && parts[1] == "variation" {
			data, _ := io.ReadAll(r.Body)
			raw, _ := j.Decode(data)
			id := stringValue(objectValue(raw).Get("requestId"))
			if row := f.rows[id]; row != nil {
				reply(200, row)
				return
			}
			original := f.rows[parts[0]]
			if original == nil {
				reply(404, j.New("error", "Not found"))
				return
			}
			row := objectValue(j.Clone(original))
			row.Set("id", id)
			objectValue(row.Get("resolved")).Ensure("settings").Set("seed", 43)
			row.Set("status", f.status)
			f.rows[id] = row
			f.submits++
			reply(202, row)
			return
		}
		if r.Method == "GET" && len(parts) == 1 && strings.HasPrefix(r.URL.Path, "/api/jobs/") {
			if row := f.rows[parts[0]]; row != nil {
				reply(200, row)
			} else {
				reply(404, j.New("error", "Not found"))
			}
			return
		}
		if r.Method == "POST" && len(parts) == 2 && parts[1] == "reference" {
			row := f.rows[parts[0]]
			if row == nil {
				reply(404, j.New("error", "Not found"))
				return
			}
			f.referenceAliases++
			hash := stringValue(objectValue(row.Get("output")).Get("sha256"))
			data, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
			f.uploads[hash] = data
			reply(201, j.New("id", hash, "sha256", hash))
			return
		}
		if r.Method == "POST" && len(parts) == 2 && parts[1] == "links" {
			f.links++
			reply(201, j.New("id", "link"))
			return
		}
		if r.Method == "POST" && len(parts) == 2 && parts[1] == "cancel" {
			f.cancels++
			row := f.rows[parts[0]]
			if row == nil {
				row = j.New("id", parts[0], "requestHash", "", "status", "cancelled")
				f.rows[parts[0]] = row
			}
			if row.Get("status") != "succeeded" {
				row.Set("status", "cancelled")
			}
			reply(200, row)
			return
		}
		if r.Method == "GET" && len(parts) == 2 && parts[1] == "image" {
			f.imageReads++
			pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
			w.Write(pixels)
			return
		}
		if r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/api/catalog/assets/") {
			hash := strings.TrimPrefix(r.URL.Path, "/api/catalog/assets/")
			if f.uploads[hash] != nil {
				reply(200, j.New("id", hash, "sha256", hash))
			} else {
				reply(404, j.New("error", "Not found"))
			}
			return
		}
		if r.Method == "POST" && r.URL.Path == "/api/assets" {
			f.uploadCalls++
			data, _ := io.ReadAll(r.Body)
			hash := fmt.Sprintf("%x", sha256.Sum256(data))
			f.uploads[hash] = data
			reply(201, j.New("id", hash, "sha256", hash))
			return
		}
		t.Errorf("Unexpected image API request: %s %s", r.Method, r.URL.Path)
		reply(500, j.New("error", "Unexpected request"))
	}))
	t.Cleanup(f.upstream.Close)
	configureImageClient(t, h.root, f.upstream.URL)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action != "jobProvider" {
			return original(ctx, action, user, args)
		}
		q := objectValue(args)
		id := stringValue(q.Get("id"))
		if q.Get("command") == "list" {
			calls := []any{}
			for id, row := range f.physical {
				calls = append(calls, row.Copy().Merge(j.New("id", id)))
			}
			return j.New("host", "image-provider", "calls", calls), nil
		}
		if q.Get("command") == "ack" {
			delete(f.physical, id)
		}
		if q.Get("command") == "start" && f.physical[id] == nil {
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			var result any
			switch effect.Get("kind") {
			case "playbook-record":
				result = []any{[]any{}}
			case "display-request":
				f.displays++
				result = j.New()
			default:
				t.Fatalf("Unexpected image client physical effect: %s", j.Encode(effect))
			}
			reply := j.New("host", "image-provider", "status", "done", "receipt", id, "input", q.Get("input"), "value", result)
			if effect.Get("kind") == "display-request" && f.displayError != "" {
				reply.Set("failure", j.New("message", f.displayError))
			}
			f.physical[id] = reply
		}
		if row := f.physical[id]; row != nil {
			return row.Copy(), nil
		}
		return j.New("host", "image-provider", "status", "missing"), nil
	}
	var err error
	f.x, err = h.executionOwner(t.Context(), j.New("executionHost", "image-provider"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := f.x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	f.job, err = profile.Enqueue(j.New("name", "image_render", "callId", "render", "owner", j.New("userId", "user-1", "runId", "image-request", "profile", "chat", "workspace", h.root), "resources", []any{}, "dependencies", []any{}, "args", j.New("operation", "generate", "prompt", "Original scene", "model", "drawing", "presets", []any{}, "filename", "drawing.png", "alt", "Drawing")))
	if err != nil {
		t.Fatal(err)
	}
	return f
}
func (f *imageRenderFixture) render(t *testing.T) *j.Object {
	t.Helper()
	value, err := f.x.renderImage(t.Context(), f.job)
	if err != nil {
		t.Fatal(err)
	}
	return objectValue(value)
}
func (f *imageRenderFixture) setStatus(status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, row := range f.rows {
		row.Set("status", status)
	}
}

func TestImageAPIClientPublishesReferenceAndResolvedSettingsWithoutImageCopy(t *testing.T) {
	f := newImageRenderFixture(t)
	result := f.render(t)
	if result.Get("ok") != true || f.submits != 1 || f.links != 1 || f.displays != 1 {
		t.Fatal(result, f.submits, f.links, f.displays)
	}
	rows, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
	if err != nil {
		t.Fatal(err)
	}
	row := rows.([]media.VisibleRecord)[0].Record
	p := objectValue(orderedMedia(row["provenance"]))
	settings := objectValue(p.Get("parameters"))
	if p.Get("prompt") != "Resolved scene" || settings.Get("seed") != float64(42) || settings.Get("model") != "drawing.safetensors" || row["storageKey"] != nil || row["imageApp"] == nil {
		t.Fatal(row)
	}
	entries, err := os.ReadDir(filepath.Join(f.x.handler.root, "users/user-1/assets"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".png") {
			t.Fatal("Clara copied an app-owned image", entry.Name())
		}
	}
	// Canonical receipt recovery must also work while the service is unreachable.
	f.upstream.Close()
	if result, err := f.x.pollImage(t.Context(), f.job); err != nil || result.Get("ok") != true || f.submits != 1 || f.displays != 1 {
		t.Fatal(result, err)
	}
}
func TestImageAPIClientRecoversLostAcceptanceWithoutResubmission(t *testing.T) {
	f := newImageRenderFixture(t)
	f.status = "running"
	f.loseReply = true
	if result := f.render(t); objectValue(result.Get("data")).Get("pending") != true {
		t.Fatal(result)
	}
	f.setStatus("succeeded")
	result, err := f.x.pollImage(t.Context(), f.job)
	if err != nil || result.Get("ok") != true || f.submits != 1 {
		t.Fatal(result, err, f.submits)
	}
}
func TestImageAPIClientObservesAcceptedEditWithoutOriginalSource(t *testing.T) {
	f := newImageRenderFixture(t)
	f.status = "running"
	source := filepath.Join(t.TempDir(), "source.png")
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	if err := os.WriteFile(source, pixels, 0600); err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("args")).Merge(j.New("operation", "edit", "input_path", source))
	if result := f.render(t); objectValue(result.Get("data")).Get("pending") != true || len(f.uploads) != 1 {
		t.Fatal(result, len(f.uploads))
	}
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	f.setStatus("succeeded")
	result, err := f.x.pollImage(t.Context(), f.job)
	if err != nil || result.Get("ok") != true || f.submits != 1 {
		t.Fatal(result, err, f.submits)
	}
}
func TestImageAPIClientRejectsMismatchedRemoteRequest(t *testing.T) {
	f := newImageRenderFixture(t)
	f.status = "running"
	f.render(t)
	f.mu.Lock()
	objectValue(f.rows[stringValue(f.job.Get("id"))].Get("request")).Set("prompt", "Different request")
	f.mu.Unlock()
	if result, err := f.x.pollImage(t.Context(), f.job); err == nil || result != nil || f.links != 0 {
		t.Fatal("Wrong request image was published", result, err)
	}
}
func TestImageAPIClientPreservesDamagedCheckpoint(t *testing.T) {
	f := newImageRenderFixture(t)
	if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("image-submission.json", j.New("started", true))); err != nil {
		t.Fatal(err)
	}
	if _, err := f.x.renderImage(t.Context(), f.job); err == nil || f.submits != 0 {
		t.Fatal("Damaged accepted work was replaced", err, f.submits)
	}
}
func TestImageAPIClientKeepsSuccessfulImageWhenPhoneOffline(t *testing.T) {
	f := newImageRenderFixture(t)
	f.displayError = "Offline"
	result := f.render(t)
	if result.Get("ok") != true || objectValue(objectValue(result.Get("data")).Get("display")).Get("ok") != false || !strings.Contains(stringValue(result.Get("text")), "Offline") {
		t.Fatal(result)
	}
}
func TestImageAPIClientRejectsOversizedEditBeforeSubmission(t *testing.T) {
	f := newImageRenderFixture(t)
	source := filepath.Join(t.TempDir(), "large.png")
	file, err := os.Create(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(33 << 20); err != nil {
		t.Fatal(err)
	}
	file.Close()
	objectValue(f.job.Get("args")).Merge(j.New("operation", "edit", "input_path", source))
	if _, err := f.x.renderImage(t.Context(), f.job); err == nil || !strings.Contains(err.Error(), "32 MiB") || f.submits != 0 {
		t.Fatal(err, f.submits)
	}
}

func TestImageAPIClientEditsAppOwnedOutputWithoutPixelTransfer(t *testing.T) {
	f := newImageRenderFixture(t)
	result := f.render(t)
	source := stringValue(objectValue(result.Get("data")).Get("asset_id"))
	profile, err := f.x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	next := f.job.Copy()
	next.Del("id")
	next.Set("callId", "edit-owned")
	next.Set("args", j.New("operation", "edit", "prompt", "Make the vase blue", "input_path", source))
	f.job, err = profile.Enqueue(next)
	if err != nil {
		t.Fatal(err)
	}
	if result := f.render(t); result.Get("ok") != true || f.referenceAliases != 1 || f.uploadCalls != 0 || f.imageReads != 0 {
		t.Fatal("App-owned editing transferred pixels", result, f.referenceAliases, f.uploadCalls, f.imageReads)
	}
}

func TestImageAdmissionRecoversTemporaryRejectionsWithOriginalRequest(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusRequestTimeout, http.StatusTooManyRequests, http.StatusServiceUnavailable} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			f := newImageRenderFixture(t)
			f.rejectSubmission = status
			if result := f.render(t); objectValue(result.Get("data")).Get("pending") != true || f.submits != 0 {
				t.Fatal("Recoverable admission rejection discarded the request", result, f.submits)
			}
			checkpoint, err := f.x.imageSubmission(f.job)
			if err != nil || objectValue(checkpoint.Get("request")).Get("requestId") != f.job.Get("id") {
				t.Fatal("Original accepted local request was lost", checkpoint, err)
			}
			if result, err := f.x.pollImage(t.Context(), f.job); err != nil || result.Get("ok") != true || f.submits != 1 || f.links != 1 {
				t.Fatal("Original request did not recover exactly once", result, err, f.submits, f.links)
			}
		})
	}
}

func TestImageAdmissionReportsDefiniteInvalidInput(t *testing.T) {
	f := newImageRenderFixture(t)
	f.rejectSubmission = http.StatusBadRequest
	if _, err := f.x.renderImage(t.Context(), f.job); err == nil || !strings.HasPrefix(err.Error(), "Image request rejected:") || f.submits != 0 {
		t.Fatal("Definite invalid input was not reported", err, f.submits)
	}
}
