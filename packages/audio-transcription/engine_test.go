package transcription

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type testEngine struct{ config Config }

func TestLoadConfigReadsEditsAndResolvesItsCachePath(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "audio.json")
	for _, model := range []string{"example/first", "other/second"} {
		data, _ := json.Marshal(Config{Limits: testLimits(t), BaseURL: "http://127.0.0.1:8894", Model: model, CacheDir: "cache", FFmpeg: "/usr/bin/ffmpeg", FFprobe: "/usr/bin/ffprobe"})
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		config, err := LoadConfig(path)
		if err != nil {
			t.Fatal(err)
		}
		if config.Model != model || config.CacheDir != filepath.Join(root, "cache") {
			t.Fatalf("incorrect config: %+v", config)
		}
	}
}

func (e *testEngine) Transcribe(ctx context.Context, path string, options Options) (Transcript, error) {
	return Transcribe(ctx, e.config, path, options)
}

type testBackend struct {
	mu         sync.Mutex
	model      string
	revision   string
	languages  []string
	attempts   int
	sizes      []int
	options    []Options
	text       string
	failAt     int
	failStatus int
	silent     bool
	malformed  bool
	onMetadata func()
	onAudio    func(*http.Request)
}

func (b *testBackend) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	b.mu.Lock()
	model, revision, metadataHook, audioHook := b.model, b.revision, b.onMetadata, b.onAudio
	languages := b.languages
	if languages == nil {
		languages = []string{"English", "Greek"}
	}
	if r.URL.Path == "/v1/asr" {
		b.mu.Unlock()
		if metadataHook != nil {
			metadataHook()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true, "model": model, "models": map[string]string{"repo": "test/" + model, "revision": revision},
			"backend": "transformers", "device": "cpu", "chunk_seconds": 15,
			"languages": languages, "defaults": Options{MaxNewTokens: 1024},
		})
		return
	}
	b.attempts++
	fail := b.failAt == b.attempts
	failStatus, silent, malformed := b.failStatus, b.silent, b.malformed
	b.mu.Unlock()
	if fail {
		w.WriteHeader(failStatus)
		_, _ = io.WriteString(w, `{"detail":"test failure"}`)
		return
	}
	var request struct {
		Audio string `json:"audio"`
		Options
	}
	// Consume the complete upload before inference, as the ASR service does.
	body, err := io.ReadAll(r.Body)
	if err != nil || json.Unmarshal(body, &request) != nil {
		return
	}
	data, err := base64.StdEncoding.DecodeString(request.Audio)
	if err != nil || len(data) <= 44 {
		w.WriteHeader(400)
		return
	}
	pcm := data[44:]
	if audioHook != nil {
		audioHook(r)
	}
	b.mu.Lock()
	b.sizes = append(b.sizes, len(pcm))
	b.options = append(b.options, request.Options)
	b.mu.Unlock()
	duration := pcmDurationMS(len(pcm))
	language := "Greek"
	result := Transcript{Model: model, DurationMS: duration, Status: "no_speech", Segments: []Segment{}}
	if !silent {
		result.Text = fmt.Sprintf("sample-%d", binary.LittleEndian.Uint16(pcm))
		if b.text != "" {
			result.Text = b.text
		}
		result.Language, result.Status = &language, "complete"
		result.Segments = []Segment{{StartMS: 0, EndMS: duration, Text: result.Text}}
	}
	if malformed {
		result.Segments = []Segment{{StartMS: 0, EndMS: duration + 1, Text: "bad"}}
	}
	_ = json.NewEncoder(w).Encode(result)
}

func fixture(t *testing.T, seconds int) (*testEngine, *testBackend, string) {
	t.Helper()
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatal(err)
		}
	}
	backend := &testBackend{model: "Qwen3-ASR-1.7B", revision: "test-revision", failStatus: 500}
	server := httptest.NewServer(backend)
	t.Cleanup(server.Close)
	root := t.TempDir()
	ffmpeg, _ := exec.LookPath("ffmpeg")
	ffprobe, _ := exec.LookPath("ffprobe")
	engine := &testEngine{config: Config{Limits: testLimits(t), BaseURL: server.URL, Model: "test/" + backend.model, CacheDir: filepath.Join(root, "cache"), FFmpeg: ffmpeg, FFprobe: ffprobe}}
	path := filepath.Join(root, "audio.wav")
	pcm := make([]byte, seconds*bytesPerSecond)
	for offset := 0; offset < len(pcm); offset += 2 {
		binary.LittleEndian.PutUint16(pcm[offset:], uint16(1000+offset/(60*bytesPerSecond)))
	}
	if err := os.WriteFile(path, wav(pcm), 0600); err != nil {
		t.Fatal(err)
	}
	return engine, backend, path
}

func TestLanguageRestrictionChangeInvalidatesSavedTranscription(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	backend.languages = []string{"English", "Greek", "Turkish"}
	if _, err := engine.Transcribe(t.Context(), path, Options{}); err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	backend.languages = []string{"English", "Greek"}
	backend.mu.Unlock()
	for range 2 {
		if _, err := engine.Transcribe(t.Context(), path, Options{}); err != nil {
			t.Fatal(err)
		}
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 2 {
		t.Fatalf("expected fresh recognition after language change and a cache hit afterwards, got %d calls", backend.attempts)
	}
}

func TestLongFileUsesOneASRReservationAndExactCacheHit(t *testing.T) {
	engine, backend, path := fixture(t, 125)
	// A second request would fail if a live listener acquired ASR between requests.
	backend.failAt, backend.failStatus = 2, 409
	first, err := engine.Transcribe(t.Context(), path, Options{Language: "greek"})
	if err != nil {
		t.Fatal(err)
	}
	if first.Model != "Qwen3-ASR-1.7B" || first.Language == nil || *first.Language != "Greek" || first.DurationMS != 125000 || len(first.Segments) != 1 {
		t.Fatalf("unexpected result: %+v", first)
	}
	if first.Segments[0].StartMS != 0 || first.Segments[0].EndMS != 125000 {
		t.Fatalf("wrong offsets: %+v", first.Segments)
	}
	// A final cache hit needs neither conversion nor a locally installed decoder.
	engine.config.FFmpeg = "/not-installed"
	second, err := engine.Transcribe(t.Context(), path, Options{Language: "Greek", MaxNewTokens: 1024})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(first, second) {
		t.Fatalf("cache changed the result: %+v", second)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 1 || !reflect.DeepEqual(backend.sizes, []int{125 * bytesPerSecond}) {
		t.Fatalf("unexpected inference: %d, %v", backend.attempts, backend.sizes)
	}
	_ = filepath.WalkDir(engine.config.CacheDir, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			t.Fatal(err)
		}
		info, err := entry.Info()
		if err != nil {
			t.Fatal(err)
		}
		want := os.FileMode(0600)
		if entry.IsDir() {
			want = 0700
		}
		if info.Mode().Perm() != want {
			t.Errorf("cache permissions at %s: %o", path, info.Mode().Perm())
		}
		return nil
	})
}

func TestCacheIdentityIncludesEffectiveOptionsAndRevision(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	for _, options := range []Options{{}, {MaxNewTokens: 1024}, {Context: "Clara"}} {
		if _, err := engine.Transcribe(t.Context(), path, options); err != nil {
			t.Fatal(err)
		}
	}
	backend.mu.Lock()
	backend.revision = "new-revision"
	backend.mu.Unlock()
	if _, err := engine.Transcribe(t.Context(), path, Options{}); err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	backend.model = "another-ASR-model"
	engine.config.Model = "test/" + backend.model
	backend.mu.Unlock()
	if _, err := engine.Transcribe(t.Context(), path, Options{}); err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 4 {
		t.Fatalf("expected four distinct inferences, got %d", backend.attempts)
	}
}

func TestSourceChangeAfterSnapshotCannotPoisonCache(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	original, _ := os.ReadFile(path)
	changed := append([]byte(nil), original...)
	binary.LittleEndian.PutUint16(changed[44:], 9000)
	backend.onMetadata = func() {
		if err := os.WriteFile(path, changed, 0600); err != nil {
			t.Error(err)
		}
	}
	first, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if first.Text != "sample-1000" {
		t.Fatalf("read mutable source instead of snapshot: %+v", first)
	}
	backend.mu.Lock()
	backend.onMetadata = nil
	backend.mu.Unlock()
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	second, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil || !reflect.DeepEqual(first, second) {
		t.Fatalf("cache poisoned: %+v %v", second, err)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 1 {
		t.Fatalf("expected original cache hit, got %d calls", backend.attempts)
	}
}

func TestSilenceIsAValidCachedResult(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	backend.silent = true
	first, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil || first.Status != "no_speech" || first.Segments == nil || !reflect.DeepEqual(first, second) {
		t.Fatalf("invalid silence: %+v %+v %v", first, second, err)
	}
}

func TestFractionalMillisecondAudioUsesBackendRounding(t *testing.T) {
	engine, _, path := fixture(t, 1)
	// Preserve the backend's floating-point operation order: 8024 samples become 501 ms.
	if err := os.WriteFile(path, wav(make([]byte, 8024*2)), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil || result.DurationMS != 501 {
		t.Fatalf("unexpected duration: %+v %v", result, err)
	}
}

func TestRejectsInvalidAudioAndLimitsBeforeInference(t *testing.T) {
	for _, kind := range []string{"bytes", "format", "options"} {
		t.Run(kind, func(t *testing.T) {
			engine, backend, path := fixture(t, 2)
			options := Options{}
			switch kind {
			case "bytes":
				if err := os.Truncate(path, engine.config.Limits.MaxAudioBytes+1); err != nil {
					t.Fatal(err)
				}
			case "format":
				if err := os.WriteFile(path, []byte("not audio"), 0600); err != nil {
					t.Fatal(err)
				}
			case "options":
				options.MaxNewTokens = -1
			}
			if _, err := engine.Transcribe(t.Context(), path, options); err == nil {
				t.Fatal("invalid input accepted")
			}
			backend.mu.Lock()
			defer backend.mu.Unlock()
			if backend.attempts != 0 {
				t.Fatal("invalid input reached inference")
			}
		})
	}
}

func TestBusyAndMalformedResponsesAreNotRetried(t *testing.T) {
	for _, kind := range []string{"busy", "malformed"} {
		t.Run(kind, func(t *testing.T) {
			engine, backend, path := fixture(t, 125)
			want := "invalid ASR"
			if kind == "busy" {
				backend.failAt, backend.failStatus, want = 1, 409, "busy"
			} else {
				backend.malformed = true
			}
			if _, err := engine.Transcribe(t.Context(), path, Options{}); err == nil || !strings.Contains(err.Error(), want) {
				t.Fatalf("expected %s, got %v", want, err)
			}
			backend.mu.Lock()
			defer backend.mu.Unlock()
			if backend.attempts != 1 {
				t.Fatalf("request was repeated %d times", backend.attempts)
			}
		})
	}
}

func TestCancellationAndRequestTimeout(t *testing.T) {
	for _, timeout := range []bool{false, true} {
		t.Run(strconv.FormatBool(timeout), func(t *testing.T) {
			engine, backend, path := fixture(t, 1)
			started := make(chan struct{})
			backend.onAudio = func(r *http.Request) { close(started); <-r.Context().Done() }
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			want := context.Canceled
			if timeout {
				ctx, cancel = context.WithTimeout(t.Context(), 500*time.Millisecond)
				defer cancel()
				want = context.DeadlineExceeded
			}
			done := make(chan error, 1)
			go func() { _, err := engine.Transcribe(ctx, path, Options{}); done <- err }()
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("inference did not start")
			}
			if !timeout {
				cancel()
			}
			select {
			case err := <-done:
				if !errors.Is(err, want) {
					t.Fatalf("expected %s, got %v", want, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("operation did not stop")
			}
		})
	}
}

func TestCancellationWaitsForDecoderExit(t *testing.T) {
	engine, _, path := fixture(t, 1)
	pidFile := filepath.Join(t.TempDir(), "pid")
	script := filepath.Join(t.TempDir(), "decoder")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho $$ > '"+pidFile+"'\nexec sleep 60\n"), 0700); err != nil {
		t.Fatal(err)
	}
	engine.config.FFmpeg = script
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { _, err := engine.Transcribe(ctx, path, Options{}); done <- err }()
	var pid int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		data, _ := os.ReadFile(pidFile)
		pid, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		if pid > 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if pid == 0 {
		t.Fatal("decoder did not start")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected cancellation, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("decoder did not stop")
	}
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("decoder remains alive: %v", err)
	}
}

func TestDecoderFailureCannotPublishSuccess(t *testing.T) {
	engine, _, path := fixture(t, 1)
	data, _ := os.ReadFile(path)
	pcmPath := filepath.Join(t.TempDir(), "pcm")
	if err := os.WriteFile(pcmPath, data[44:], 0600); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(t.TempDir(), "decoder")
	if err := os.WriteFile(script, []byte("#!/bin/sh\ncat '"+pcmPath+"'\necho 'decoder failed' >&2\nexit 7\n"), 0700); err != nil {
		t.Fatal(err)
	}
	engine.config.FFmpeg = script
	if _, err := engine.Transcribe(t.Context(), path, Options{}); err == nil || !strings.Contains(err.Error(), "decoder failed") {
		t.Fatalf("decoder failure hidden: %v", err)
	}
	files, _ := filepath.Glob(filepath.Join(engine.config.CacheDir, "*.json"))
	if len(files) != 0 {
		t.Fatalf("published a failed result: %v", files)
	}
}

func wav(pcm []byte) []byte {
	return append(PCMHeader(len(pcm), sampleRate), pcm...)
}

func TestOversizedDecodedAudioStopsBeforeInference(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	engine.config.Limits.MaxAudioBytes = 2 * bytesPerSecond
	script := filepath.Join(t.TempDir(), "decoder")
	// A compressed input can decode beyond the limit despite its small source size.
	if err := os.WriteFile(script, fmt.Appendf(nil, "#!/bin/sh\nexec head -c %d /dev/zero\n", engine.config.Limits.MaxAudioBytes+bytesPerSecond), 0700); err != nil {
		t.Fatal(err)
	}
	engine.config.FFmpeg = script
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, err := engine.Transcribe(ctx, path, Options{}); err == nil || !strings.Contains(err.Error(), "exceeds configured byte limit") {
		t.Fatalf("expected decoded audio limit, got %v", err)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 0 {
		t.Fatal("oversized decoded audio reached inference")
	}
	files, err := os.ReadDir(engine.config.CacheDir)
	if err != nil || len(files) != 0 {
		t.Fatalf("temporary audio or cache left behind: %v %v", files, err)
	}
}

func testLimits(t *testing.T) Limits {
	t.Helper()
	// The documented safeguards (README): 1 GiB source/decoded audio, 64 MiB
	// responses and pending PCM, 4 MiB CLI requests, 1 MiB diagnostics, 120 s
	// metadata and 600 s probe timeouts. Tests own these values; they do not
	// read a deployment config file.
	return Limits{
		MaxAudioBytes:          1 << 30,
		MaxResponseBytes:       64 << 20,
		MaxRequestBytes:        4 << 20,
		MaxDiagnosticBytes:     1 << 20,
		MetadataTimeoutSeconds: 120,
		ProbeTimeoutSeconds:    600,
		MaxPendingAudioBytes:   64 << 20,
	}
}

func TestAudioAndOptionsAboveOldLimitsUseOneRequest(t *testing.T) {
	engine, backend, path := fixture(t, 2200)
	options := Options{Context: strings.Repeat("vocabulary ", 1000), MaxNewTokens: 16000}
	result, err := engine.Transcribe(t.Context(), path, options)
	if err != nil || result.DurationMS != 2200000 {
		t.Fatalf("long audio rejected: %+v %v", result, err)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 1 || backend.sizes[0] <= 64<<20 || !reflect.DeepEqual(backend.options[0], options) {
		t.Fatalf("long audio or options altered: calls=%d sizes=%v", backend.attempts, backend.sizes)
	}
}

func TestLargeTranscriptAboveOldResponseLimitIsCached(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	backend.text = strings.Repeat("a", 5<<20)
	first, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := engine.Transcribe(t.Context(), path, Options{})
	if err != nil || first.Text != backend.text || !reflect.DeepEqual(first, second) {
		t.Fatalf("large transcript rejected or changed: %v", err)
	}
	backend.mu.Lock()
	defer backend.mu.Unlock()
	if backend.attempts != 1 {
		t.Fatalf("large cache missed: %d requests", backend.attempts)
	}
}

func TestTranscriptionKeepsSymlinkedCacheAndReusesResult(t *testing.T) {
	engine, backend, path := fixture(t, 1)
	real := filepath.Join(t.TempDir(), "real-cache")
	if err := os.Mkdir(real, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, engine.config.CacheDir); err != nil {
		t.Fatal(err)
	}
	first, err := engine.Transcribe(context.Background(), path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := engine.Transcribe(context.Background(), path, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(first, second) || backend.attempts != 1 {
		t.Fatal("recognition was repeated instead of reusing the published cache", backend.attempts, first, second)
	}
	entries, err := os.ReadDir(real)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	info, err := entries[0].Info()
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal(info, err)
	}
}
