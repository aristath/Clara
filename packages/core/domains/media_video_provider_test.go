package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// These requests, model identities and expectations are preserved from
// videogen.test.ts at 67874fb5. The replacement uses actual disposable HTTP.
func videoProviderFixture(t *testing.T, serve func(http.ResponseWriter, *http.Request)) *videoProvider {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(serve))
	t.Cleanup(server.Close)
	configuration := media.VideoConfig()
	return &videoProvider{baseURL: server.URL, models: objectValue(wireObject(configuration).Get("models"))}
}

func videoTestHealth() *j.Object {
	return j.New("capabilities", j.New("api_version", 3), "model", "minimax_h3_ref2va_pruned-Q4_K_M.gguf", "encoder", "qwen3vl_32b_minimax_h3-Q4_K_M.gguf", "backend", "CUDA ComfyUI")
}

func videoTestRequest() *j.Object {
	return j.New("id", "stable-id", "prompt", "A boat", "width", 1024, "height", 608, "steps", 5, "seed", 42, "duration_seconds", 4, "include_audio", true)
}

func TestNativeVideoProviderQualifiesBeforeSendingExactFrozenRequest(t *testing.T) {
	input := videoTestRequest().Merge(j.New("reference_images", []any{j.New("mime", "image/png", "base64", "a")}, "reference_videos", []any{j.New("mime", "video/mp4", "base64", "b")}, "reference_audios", []any{j.New("mime", "audio/wav", "base64", "c")}, "guidance", 3))
	health, submissions, guards := 0, 0, 0
	client := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			health++
			jsonResponse(w, 200, videoTestHealth())
		case "/jobs":
			submissions++
			actual, err := body(r)
			if err != nil || string(j.Encode(actual)) != string(j.Encode(input)) || r.Header.Get("Content-Type") != "application/json" || health != 1 || guards != 1 {
				t.Error("Frozen request or qualification changed", actual, err, health, guards)
			}
			jsonResponse(w, 202, j.New("id", "stable-id", "status", "queued"))
		default:
			t.Error("Unexpected request", r.URL.Path)
		}
	})
	job, err := client.submit(t.Context(), input, func() error { guards++; return nil })
	if err != nil || job.Get("id") != "stable-id" || job.Get("status") != "queued" || submissions != 1 {
		t.Fatal(job, err, submissions)
	}
}

func TestNativeVideoProviderRejectsUnqualifiedRuntimeBeforeSubmission(t *testing.T) {
	for _, patch := range []*j.Object{
		j.New("backend", "Intel XPU"), j.New("backend", "Vulkan"), j.New("model", "another-model"), j.New("encoder", "another-encoder"), j.New("ready", false),
	} {
		t.Run(string(j.Encode(patch)), func(t *testing.T) {
			requests := 0
			client := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
				requests++
				if r.URL.Path != "/health" {
					t.Error("Unqualified runtime received generation")
				}
				jsonResponse(w, 200, videoTestHealth().Merge(patch))
			})
			if _, err := client.submit(t.Context(), videoTestRequest(), nil); err == nil || requests != 1 {
				t.Fatal(err, requests)
			}
		})
	}
	for _, entry := range []any{nil, j.New("model", "wan-remix", "encoder", "wrong", "ready", true), j.New("model", "wan-remix", "encoder", "wan_remix_umt5_bf16_comfy.safetensors", "ready", false)} {
		client := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/health" {
				t.Error("Unqualified WAN received generation")
			}
			jsonResponse(w, 200, videoTestHealth().Merge(j.New("models", j.New("wan-remix", entry))))
		})
		if _, err := client.submit(t.Context(), videoTestRequest().Merge(j.New("model", "wan-remix")), nil); err == nil {
			t.Fatal("Unqualified WAN accepted")
		}
	}
}

func TestNativeVideoProviderRequiresVersionThreeAndLateSubmissionGuard(t *testing.T) {
	for _, version := range []int{2, 3} {
		requests := 0
		client := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
			requests++
			if r.URL.Path != "/health" {
				t.Error("Rejected or cancelled request was submitted")
			}
			jsonResponse(w, 200, videoTestHealth().Merge(j.New("capabilities", j.New("api_version", version))))
		})
		guarded := 0
		_, err := client.submit(t.Context(), videoTestRequest(), func() error { guarded++; return context.Canceled })
		if err == nil || requests != 1 || version == 2 && guarded != 0 || version == 3 && (guarded != 1 || !errors.Is(err, context.Canceled)) {
			t.Fatal(version, err, guarded, requests)
		}
	}
}

func TestNativeVideoProviderRetainsUncertainAcceptanceAndDefiniteRejection(t *testing.T) {
	for _, test := range []struct {
		name, receipt string
		status        int
		unknown       bool
	}{
		{"lost-connection", "", 0, true},
		{"truncated-json", `{"id":"stable-id","status":`, 202, true},
		{"wrong-id", `{"id":"wrong-id","status":"queued"}`, 202, true},
		{"wrong-status", `{"id":"stable-id","status":"unexpected"}`, 202, true},
		{"server-error-after-acceptance", "error after acceptance", 500, true},
		{"busy", "busy", 409, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			var posts atomic.Int32
			client := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/health" {
					jsonResponse(w, 200, videoTestHealth())
					return
				}
				posts.Add(1)
				if test.status == 0 {
					connection, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					_ = connection.Close()
					return
				}
				w.WriteHeader(test.status)
				fmt.Fprint(w, test.receipt)
			})
			_, err := client.submit(t.Context(), videoTestRequest(), nil)
			var unknown *conversations.JobOutcomeUnknown
			if err == nil || errors.As(err, &unknown) != test.unknown || posts.Load() != 1 {
				t.Fatal(err, posts.Load())
			}
		})
	}
}

func TestNativeVideoProviderObservesAndCancelsOnlyNamedJob(t *testing.T) {
	requests := 0
	client := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		requests++
		switch r.URL.Path {
		case "/jobs/missing", "/jobs/missing/cancel":
			w.WriteHeader(404)
		case "/jobs/stable-id":
			jsonResponse(w, 200, j.New("id", "stable-id", "status", "running"))
		case "/jobs/stable-id/cancel":
			if r.Method != http.MethodPost {
				t.Error(r.Method)
			}
			jsonResponse(w, 200, j.New("status", "running"))
		default:
			t.Error("Unexpected target", r.URL.Path)
		}
	})
	job, err := client.status(t.Context(), "missing")
	if err != nil || job != nil {
		t.Fatal(job, err)
	}
	job, err = client.status(t.Context(), "stable-id")
	if err != nil || job.Get("status") != "running" {
		t.Fatal(job, err)
	}
	for _, id := range []string{"stable-id", "missing"} {
		if err := client.cancel(t.Context(), id); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := client.status(t.Context(), "../other"); err == nil || requests != 4 {
		t.Fatal(err, requests)
	}
}

func TestNativeVideoReleasesOnlyConfiguredIdleGPUAndReportsFailure(t *testing.T) {
	var requests atomic.Int32
	var status atomic.Int32
	status.Store(200)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != "POST" || r.URL.Path != "/release-idle" {
			t.Error("Release changed its configured endpoint", r.Method, r.URL.Path)
		}
		w.WriteHeader(int(status.Load()))
	}))
	defer server.Close()
	provider := &videoProvider{baseURL: server.URL}
	if err := provider.releaseGPU(t.Context()); err != nil || requests.Load() != 0 {
		t.Fatal("Unset release endpoint made a request", err)
	}
	provider.releaseURL = server.URL + "/release-idle"
	if err := provider.releaseGPU(t.Context()); err != nil || requests.Load() != 1 {
		t.Fatal("Configured GPU release failed", err)
	}
	status.Store(409)
	if err := provider.releaseGPU(t.Context()); err == nil || !strings.Contains(err.Error(), "409") || requests.Load() != 2 {
		t.Fatal("Release failure was hidden or retried", err)
	}
}
