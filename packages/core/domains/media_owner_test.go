package domains

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	media "github.com/aristath/go-media"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaPreparationUsesDirectoryIdentityRatherThanJSONKeyOrder(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	for _, name := range []string{"z", "a"} {
		directory := filepath.Join(root, name, "assets")
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
		input := j.New("request", j.New("op", "get", "directory", directory, "id", "missing"), "prepareOnly", true)
		if reply := h.mediaCall(context.Background(), input); reply.Get("error") != nil {
			t.Fatal(reply)
		}
	}
	snapshot := h.mediaCheckpoint()
	directories := objectValue(snapshot.Get("directories"))
	reversed := j.New()
	keys := directories.Keys()
	for i := len(keys) - 1; i >= 0; i-- {
		reversed.Set(keys[i], directories.Get(keys[i]))
	}
	snapshot.Set("directories", reversed)
	input := j.New("media", snapshot, "request", j.New("op", "get", "directory", filepath.Join(root, "a", "assets"), "id", "missing"))
	reply := h.mediaCall(context.Background(), input)
	if reply.Get("next") != nil || reply.Get("error") != nil || !reply.Has("result") {
		t.Fatalf("Unchanged observations caused another preparation loop: %s", j.Encode(reply))
	}
}

func TestMediaReplyRetainsPublishedErrno(t *testing.T) {
	err := &media.PublishedError{Cause: &os.PathError{Op: "sync", Path: "assets", Err: syscall.EIO}}
	reply := mediaReply(nil, err)
	var native struct {
		Error     string
		Errno     int
		Published bool
	}
	if decodeError := json.Unmarshal(j.Encode(reply), &native); decodeError != nil {
		t.Fatal(decodeError)
	}
	if native.Error != err.Cause.Error() || native.Errno != -int(syscall.EIO) || !native.Published {
		t.Fatalf("Published outcome lost: %s", j.Encode(reply))
	}
	if !errors.Is(err.Cause, syscall.EIO) {
		t.Fatal("Fault fixture lost its real errno")
	}
}

func TestPublicMediaUpdateWaitsForOriginalDirectoryHandoff(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "users", "user-1", "assets")
	blocked, mirrored := true, false
	h := New(root, root, "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("Unexpected effect %s", action)
		}
		if args != nil {
			directories := objectValue(objectValue(objectValue(args).Get("media")).Get("directories"))
			if directories.Get(directory) == nil {
				t.Fatal("Original media directory was omitted from the handoff")
			}
			if blocked {
				return nil, errors.New("Observation transport unavailable")
			}
			mirrored = true
		}
		return nil, nil
	})
	defer h.Close()
	if _, err := h.media.Publish(directory, strings.NewReader("bytes"), media.Record{"id": "regenerate", "filename": "saved.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	patch := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("PATCH", "/api/media/regenerate", strings.NewReader(`{"description":"edited"}`)), "user-1", false)
		return w
	}
	if w := patch(); w.Code != 503 {
		t.Fatal("Failed observation handoff was ignored", w.Code, w.Body.String())
	}
	row, err := h.media.Run(media.Record{"op": "get", "directory": directory, "id": "regenerate"})
	if err != nil || row.(media.Record)["description"] != "" {
		t.Fatal("Metadata changed before its original directory was retained", row, err)
	}
	blocked = false
	if w := patch(); w.Code != 200 || !mirrored || !strings.Contains(w.Body.String(), `"description":"edited"`) {
		t.Fatal("Metadata update did not recover", w.Code, w.Body.String())
	}
}

func TestDisplayByteReaderUsesTheSharedOwnerInsteadOfAStalePath(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	directory := filepath.Join(root, "users", "user-1", "assets")
	if _, err := h.media.Publish(directory, strings.NewReader("original"), media.Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(root, "foreign")
	if err := os.WriteFile(foreign, []byte("foreign"), 0600); err != nil {
		t.Fatal(err)
	}
	read := func() *httptest.ResponseRecorder {
		body := j.New("asset", j.New("id", "saved", "filename", "display-image", "mimeType", "text/plain"), "path", foreign, "scope", orderedMedia(h.mediaScope("user-1")))
		r := httptest.NewRequest("POST", "/_clara/media/file", strings.NewReader(string(j.Encode(body))))
		r.Header.Set("Range", "bytes=1-3")
		w := httptest.NewRecorder()
		h.mediaFileHTTP(w, r)
		return w
	}
	if w := read(); w.Code != 206 || w.Body.String() != "rig" {
		t.Fatalf("Scoped reader followed stale path: %d %q", w.Code, w.Body.String())
	}
	held := directory + "-held"
	if err := os.Rename(directory, held); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if w := read(); w.Code != 500 || strings.Contains(w.Body.String(), "foreign") {
		t.Fatalf("Replacement tree served: %d %q", w.Code, w.Body.String())
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	if w := read(); w.Code != 206 || w.Body.String() != "rig" {
		t.Fatalf("Original source failed to recover: %d %q", w.Code, w.Body.String())
	}
}
