package domains

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func nativeDisplayFixture(t *testing.T, handler http.Handler) *ExecutionProvider {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "shared/phone-display.json"), j.Encode(j.New("url", server.URL, "token", "controlled-native-display-token-32-bytes-long")), 0600); err != nil {
		t.Fatal(err)
	}
	provider := NewExecutionProvider(root, func(context.Context, string, string, any) (any, error) {
		t.Error("native display reached Node")
		return nil, nil
	})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	return provider
}

func TestNativeDisplayRetainsTheAcceptedCueAndOriginalResult(t *testing.T) {
	accepted, release := make(chan struct{}), make(chan struct{})
	var requests atomic.Int32
	provider := nativeDisplayFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer controlled-native-display-token-32-bytes-long" || r.URL.Path != "/attention" || r.Method != "POST" {
			t.Error("display request lost native authentication or target")
		}
		data, _ := io.ReadAll(r.Body)
		if string(data) != `{"message":"Original cue"}` {
			t.Error("display cue changed", string(data))
		}
		close(accepted)
		<-release
		jsonResponse(w, 200, j.New("online", true, "attention", j.New("id", "original")))
	}))
	input := j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", "user-1")), "effect", j.New("kind", "display-request", "path", "/attention", "method", "POST", "timeoutMs", 5000, "body", j.New("message", "Original cue")))
	ctx, cancel := context.WithCancel(t.Context())
	if _, err := provider.Call(ctx, "jobProvider", "user-1", j.New("command", "start", "id", "cue", "input", input)); err != nil {
		t.Fatal(err)
	}
	<-accepted
	cancel()
	close(release)
	original := waitNativePhysicalReceipt(t, provider, "cue")
	if original.Has("failure") || objectValue(objectValue(original.Get("value")).Get("attention")).Get("id") != "original" {
		t.Fatal(original)
	}
	replay, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "cue", "input", input))
	if err != nil || objectValue(replay).Get("receipt") != original.Get("receipt") || requests.Load() != 1 {
		t.Fatal("accepted cue was repeated", replay, err, requests.Load())
	}
	provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "cue", "receipt", original.Get("receipt")))
}

func TestNativeDisplayStreamsTheSavedMediaAndMarksLostRepliesUncertain(t *testing.T) {
	for _, lost := range []bool{false, true} {
		t.Run(map[bool]string{false: "stream", true: "lost-reply"}[lost], func(t *testing.T) {
			var requests atomic.Int32
			metadata := j.New("asset_id", "saved", "mime", "image/png", "nsfw", true)
			provider := nativeDisplayFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				data, _ := io.ReadAll(r.Body)
				if string(data) != "original media" || r.ContentLength != 14 || r.Header.Get("Content-Type") != "image/png" || r.Header.Get("X-Clara-Display") != base64.StdEncoding.EncodeToString(j.Encode(metadata)) {
					t.Error("saved media stream or metadata changed", string(data), r.Header, r.ContentLength)
				}
				if lost {
					connection, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					connection.Close()
					return
				}
				jsonResponse(w, 200, j.New("online", true, "mode", "media"))
			}))
			path := filepath.Join(t.TempDir(), "media")
			if err := os.WriteFile(path, []byte("original media"), 0600); err != nil {
				t.Fatal(err)
			}
			directory, err := storage.SnapshotDirectory(filepath.Dir(path))
			if err != nil {
				t.Fatal(err)
			}
			input := j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", "user-1")), "effect", j.New("kind", "display-request", "path", "/display", "method", "POST", "timeoutMs", 5000, "file", j.New("path", path, "directory", wireObject(directory), "size", 14, "mime", "image/png", "metadata", metadata)))
			provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "media", "input", input))
			receipt := waitNativePhysicalReceipt(t, provider, "media")
			if lost {
				if objectValue(receipt.Get("failure")).Get("outcomeUnknown") != true {
					t.Fatal("lost cue reply claimed a known outcome", receipt)
				}
			} else if receipt.Has("failure") || objectValue(receipt.Get("value")).Get("mode") != "media" {
				t.Fatal(receipt)
			}
			replay, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "media", "input", input))
			if err != nil || objectValue(replay).Get("receipt") != receipt.Get("receipt") || requests.Load() != 1 {
				t.Fatal("media was resent after a lost reply", err, requests.Load())
			}
			provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "media", "receipt", receipt.Get("receipt")))
		})
	}
}

func TestNativePhoneConfigurationRejectsSubstitutedStorageAndRecoversItsOriginalSource(t *testing.T) {
	var requests atomic.Int32
	p := nativeDisplayFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		jsonResponse(w, 200, j.New("online", true))
	}))
	effect := j.New("path", "/status", "method", "GET")
	if reply := p.displayRequest(t.Context(), "user-1", effect); reply.Has("failure") {
		t.Fatal(reply)
	}
	root := filepath.Dir(p.templates)
	shared := filepath.Join(root, "shared")
	configuration, err := os.ReadFile(filepath.Join(shared, "phone-display.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(shared, shared+"-original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(shared, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shared, "phone-display.json"), configuration, 0600); err != nil {
		t.Fatal(err)
	}
	if reply := p.displayRequest(t.Context(), "user-1", effect); !reply.Has("failure") || requests.Load() != 1 {
		t.Fatal("Substituted phone storage was accepted", reply, requests.Load())
	}
	observed := p.observations.observe(nil)
	if err := p.Close(t.Context()); err != nil {
		t.Fatal(err)
	}
	replacement := NewExecutionProvider(root, nil)
	t.Cleanup(func() {
		if err := replacement.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	replacement.observations.observe(observed)
	if reply := replacement.displayRequest(t.Context(), "user-1", effect); !reply.Has("failure") || requests.Load() != 1 {
		t.Fatal("Owner replacement forgot original phone storage", reply)
	}
	if err := os.RemoveAll(shared); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(shared+"-original", shared); err != nil {
		t.Fatal(err)
	}
	if reply := replacement.displayRequest(t.Context(), "user-1", effect); reply.Has("failure") || requests.Load() != 2 {
		t.Fatal("Original phone source did not recover", reply, requests.Load())
	}
}

func TestNativePhoneOpenRejectsAnOutdatedAttentionBeforeLaunchingAProcess(t *testing.T) {
	p := nativeDisplayFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("Browser validation contacted phone") }))
	if err := os.WriteFile(filepath.Join(filepath.Dir(p.templates), "shared/phone-display-link.json"), j.Encode(j.New("link", "newer", "id", "public")), 0600); err != nil {
		t.Fatal(err)
	}
	reply := p.openDisplayChat(t.Context(), j.New("chatId", "public", "linkId", "older", "url", "https://untrusted.example/"))
	if objectValue(reply.Get("failure")).Get("status") != float64(409) {
		t.Fatal("Stale attention reached browser launch", reply)
	}
}

func TestNativeDisplayMediaRejectsDirectorySubstitutionAndChangedSizeBeforeSending(t *testing.T) {
	var requests atomic.Int32
	p := nativeDisplayFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		io.Copy(io.Discard, r.Body)
		jsonResponse(w, 200, j.New("online", true))
	}))
	directory := filepath.Join(t.TempDir(), "assets")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "original.png")
	if err := os.WriteFile(path, []byte("original media"), 0600); err != nil {
		t.Fatal(err)
	}
	identity, err := storage.SnapshotDirectory(directory)
	if err != nil {
		t.Fatal(err)
	}
	effect := j.New("path", "/display", "method", "POST", "file", j.New("path", path, "directory", wireObject(identity), "size", float64(14), "mime", "image/png", "metadata", j.New("asset_id", "original")))
	if err := os.Rename(directory, directory+"-original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("unwanted media"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := p.displayRequest(t.Context(), "user-1", effect); !reply.Has("failure") || requests.Load() != 0 {
		t.Fatal("Substituted media was sent", reply)
	}
	if err := os.RemoveAll(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory+"-original", directory); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("different length"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := p.displayRequest(t.Context(), "user-1", effect); !reply.Has("failure") || requests.Load() != 0 {
		t.Fatal("Changed media was sent", reply)
	}
	if err := os.WriteFile(path, []byte("original media"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := p.displayRequest(t.Context(), "user-1", effect); reply.Has("failure") || requests.Load() != 1 {
		t.Fatal("Original restored media did not recover", reply)
	}
}
