package domains

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaDeletionRetainsAcceptedCleanupAcrossCoreReplacementAndDamagedIntent(t *testing.T) {
	for _, missingReceipt := range []bool{false, true} {
		t.Run(map[bool]string{false: "retained outcome", true: "unavailable outcome"}[missingReceipt], func(t *testing.T) {
			h, p, _ := nativeManualFixture(t, "await finish({ok:true});")
			h.appRoot = editableContextApp(t)
			directory := filepath.Join(h.root, "users/user-1/assets")
			intent := filepath.Join(directory, ".deletions/video.json")
			var deletes atomic.Int32
			original := make(chan []byte, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "DELETE" || r.URL.Path != "/jobs/accepted-video" {
					t.Error("cleanup changed accepted target", r.Method, r.URL.Path)
				}
				deletes.Add(1)
				data, err := os.ReadFile(intent)
				if err != nil {
					t.Error(err)
					w.WriteHeader(500)
					return
				}
				if err := os.WriteFile(intent, []byte("damaged acknowledgement"), 0600); err != nil {
					t.Error(err)
					w.WriteHeader(500)
					return
				}
				original <- data
				w.WriteHeader(200)
			}))
			defer server.Close()
			if err := os.WriteFile(filepath.Join(h.appRoot, "data/runtime.json"), j.Encode(j.New("services", j.New("videoBaseUrl", server.URL))), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := h.media.Publish(directory, bytes.NewBufferString("video bytes"), media.Record{"id": "video", "filename": "video.mp4", "mimeType": "video/mp4", "source": "tool", "provenance": media.Record{"tool": "generate_video", "backend_job_id": "accepted-video"}}, 1000); err != nil {
				t.Fatal(err)
			}
			finished := make(chan error, 1)
			go func() { _, err := h.deleteMediaFiles(t.Context(), "user-1", "video", nil); finished <- err }()
			var retained []byte
			select {
			case retained = <-original:
			case <-time.After(3 * time.Second):
				t.Fatal("cleanup never reached provider")
			}
			t.Cleanup(func() {
				if _, err := os.Stat(intent); err == nil {
					_ = os.WriteFile(intent, retained, 0600)
				}
			})
			var receipt *j.Object
			deadline := time.Now().Add(3 * time.Second)
			for {
				for _, value := range p.calls.inventory("user-1") {
					row := objectValue(value)
					job := objectValue(objectValue(row.Get("input")).Get("job"))
					if job.Get("mediaDeletion") == "video" && row.Get("status") == "done" {
						receipt = row
						break
					}
				}
				if receipt != nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("accepted cleanup outcome not retained")
				}
				time.Sleep(time.Millisecond)
			}
			if missingReceipt {
				if _, err := p.calls.request("user-1", j.New("command", "ack", "id", receipt.Get("id"), "receipt", receipt.Get("receipt"))); err != nil {
					t.Fatal(err)
				}
			}
			h.Close()
			select {
			case <-finished:
			case <-time.After(3 * time.Second):
				t.Fatal("old Core did not detach from local settlement")
			}
			replacement := New(h.root, h.appRoot, "user-1", p.Call)
			t.Cleanup(replacement.Close)
			if err := replacement.restoreObservations(t.Context()); err != nil {
				t.Fatal(err)
			}
			if missingReceipt {
				frame := j.New("mediaDeletionOwner", "user-1", "mediaDeletionRecord", objectValue(objectValue(receipt.Get("input")).Get("job")).Get("mediaDeletionRecord"))
				if _, err := replacement.deleteMediaFiles(t.Context(), "user-1", "video", frame); err == nil || !strings.Contains(err.Error(), "restore its canonical intent") {
					t.Fatal("missing outcome authorized a fresh delete", err)
				}
				value, err := j.Decode(retained)
				if err != nil {
					t.Fatal(err)
				}
				objectValue(value).Set("backends", []any{})
				retained = j.Encode(value)
			} else if err := replacement.retryMediaDeletions(t.Context()); err != nil {
				t.Fatal(err)
			}
			if !missingReceipt {
				if _, err := replacement.media.Publish(directory, bytes.NewBufferString("healthy"), media.Record{"id": "healthy", "filename": "healthy.txt", "mimeType": "text/plain"}, 2); err != nil {
					t.Fatal(err)
				}
				if deleted, err := replacement.deleteMediaFiles(t.Context(), "user-1", "healthy", nil); err != nil || !deleted {
					t.Fatal("damaged cleanup blocked independent work", deleted, err)
				}
			}
			if raw, err := os.ReadFile(intent); err != nil || string(raw) != "damaged acknowledgement" || deletes.Load() != 1 {
				t.Fatal("damaged intent overwritten or cleanup repeated", string(raw), err, deletes.Load())
			}
			if err := os.WriteFile(intent, retained, 0600); err != nil {
				t.Fatal(err)
			}
			if err := replacement.retryMediaDeletions(t.Context()); err != nil {
				t.Fatal(err)
			}
			deadline = time.Now().Add(3 * time.Second)
			for {
				_, err := os.Stat(intent)
				if os.IsNotExist(err) {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("original intent did not settle", err)
				}
				time.Sleep(time.Millisecond)
			}
			if deletes.Load() != 1 {
				t.Fatal("accepted cleanup repeated after repair", deletes.Load())
			}
			if err := replacement.retryMediaDeletions(t.Context()); err != nil {
				t.Fatal(err)
			}
			if calls := p.calls.inventory("user-1"); len(calls) != 0 {
				t.Fatal("settled cleanup retained physical outcomes", string(j.Encode(calls)))
			}
		})
	}
}

func TestMediaDeletionRetriesRejectedBackendWithoutLosingCanonicalTarget(t *testing.T) {
	h, p, _ := nativeManualFixture(t, "await finish({ok:true});")
	h.appRoot = editableContextApp(t)
	var requests atomic.Int32
	var ready atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "DELETE" || r.URL.Path != "/jobs/rejected-video" {
			t.Error("wrong cleanup target", r.Method, r.URL.Path)
		}
		requests.Add(1)
		if !ready.Load() {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
	}))
	defer server.Close()
	if err := os.WriteFile(filepath.Join(h.appRoot, "data/runtime.json"), j.Encode(j.New("services", j.New("videoBaseUrl", server.URL))), 0600); err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(h.root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, bytes.NewBufferString("video"), media.Record{"id": "video", "filename": "video.mp4", "mimeType": "video/mp4", "source": "tool", "provenance": media.Record{"tool": "generate_video", "backend_job_id": "rejected-video"}}, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := h.deleteMediaFiles(t.Context(), "user-1", "video", nil); err == nil || !strings.Contains(err.Error(), "HTTP 503") {
		t.Fatal("rejected cleanup reported success", err)
	}
	h.stopMediaCleanup()
	intent := filepath.Join(directory, ".deletions/video.json")
	data, err := os.ReadFile(intent)
	if err != nil || !strings.Contains(string(data), "rejected-video") {
		t.Fatal("rejected target lost", string(data), err)
	}
	if calls := p.calls.inventory("user-1"); len(calls) != 0 {
		t.Fatal("rejected receipt not retired", string(j.Encode(calls)))
	}
	before := requests.Load()
	ready.Store(true)
	if err := h.retryMediaDeletions(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(intent); !os.IsNotExist(err) || requests.Load() != before+1 {
		t.Fatal("repair did not retry original target once", requests.Load(), before, err)
	}
}

func TestImageBackendCleanupPreservesOtherOwnersAndRetriesInSharedOwner(t *testing.T) {
	for _, pending := range []bool{false, true} {
		t.Run(map[bool]string{false: "shared backend output", true: "shared owner pending cleanup"}[pending], func(t *testing.T) {
			h, p, _ := nativeManualFixture(t, "await finish({ok:true});")
			h.appRoot = editableContextApp(t)
			store := filepath.Join(h.root, "image-store")
			if err := os.WriteFile(filepath.Join(h.appRoot, "data/runtime.json"), j.Encode(j.New("media", j.New("imageStores", []any{store}))), 0600); err != nil {
				t.Fatal(err)
			}
			user := "user-1"
			if pending {
				user = "clara"
			}
			directory := filepath.Join(h.root, "users", user, "assets")
			const backend = "0123456789abcdef0123456789abcdef"
			folder := filepath.Join(store, "output", backend)
			if pending {
				folder = filepath.Join(store, "jobs", backend)
			}
			if err := os.MkdirAll(folder, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(folder, "image.png"), []byte("retained output"), 0600); err != nil {
				t.Fatal(err)
			}
			if pending {
				if err := os.WriteFile(filepath.Join(folder, "job.json"), []byte(`{"status":"generating"}`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			publish := func(id string) {
				t.Helper()
				if _, err := h.media.Publish(directory, bytes.NewBufferString(id), media.Record{"id": id, "filename": id + ".png", "mimeType": "image/png", "source": "tool", "provenance": media.Record{"tool": "generate_image", "backend_job_id": backend}}, 1); err != nil {
					t.Fatal(err)
				}
			}
			publish("image-a")
			if !pending {
				publish("image-b")
			}
			var cleanups atomic.Int32
			execute := p.calls.execute
			p.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
				if objectValue(input.Get("effect")).Get("kind") == "playbook-process" {
					cleanups.Add(1)
				}
				return execute(ctx, input, call)
			}
			remove := func(id string) (bool, error) {
				if pending {
					return h.deleteLibraryMedia(t.Context(), "user-1", id, nil)
				}
				return h.deleteMediaFiles(t.Context(), "user-1", id, nil)
			}
			deleted, err := remove("image-a")
			if !pending {
				if err != nil || !deleted {
					t.Fatal(deleted, err)
				}
				if _, err := os.Stat(folder); err != nil || cleanups.Load() != 0 {
					t.Fatal("backend output deleted before last owner", err, cleanups.Load())
				}
				if deleted, err := remove("image-b"); err != nil || !deleted {
					t.Fatal(deleted, err)
				}
				if _, err := os.Stat(folder); !os.IsNotExist(err) || cleanups.Load() != 1 {
					t.Fatal("last owner did not remove backend once", err, cleanups.Load())
				}
			} else {
				if err == nil || !strings.Contains(err.Error(), "cleanup is pending") {
					t.Fatal("active backend cleanup reported success", deleted, err)
				}
				h.stopMediaCleanup()
				intent := filepath.Join(directory, ".deletions/image-a.json")
				if _, err := os.Stat(intent); err != nil {
					t.Fatal("shared owner lost pending cleanup", err)
				}
				if _, err := os.Stat(filepath.Join(h.root, "users/user-1/assets/.deletions/image-a.json")); !os.IsNotExist(err) {
					t.Fatal("cleanup copied into viewer profile", err)
				}
				before := cleanups.Load()
				if err := os.WriteFile(filepath.Join(folder, "job.json"), []byte(`{"status":"completed"}`), 0600); err != nil {
					t.Fatal(err)
				}
				if err := h.retryMediaDeletions(t.Context()); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(intent); !os.IsNotExist(err) || cleanups.Load() != before+1 {
					t.Fatal("shared repair did not settle original target", err, before, cleanups.Load())
				}
				if _, err := os.Stat(folder); !os.IsNotExist(err) {
					t.Fatal("shared backend files survived completion", err)
				}
			}
		})
	}
}
