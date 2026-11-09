package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeMediaDeletionHTTPPreservesOwnedSharedPrivateAndPendingBoundaries(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Deletion invoked inference") })
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		switch action {
		case "playbookReferences":
			return []any{}, nil
		case "domainObservations":
			value, err := original(ctx, action, user, args)
			if args == nil && err == nil {
				return objectValue(value).Copy().Merge(j.New("active", []any{j.New("toolInvocation", j.New("name", "image_render"), "reference", "protected-media")})), nil
			}
			return value, err
		case "jobProvider":
			if objectValue(args).Get("command") != "list" {
				t.Error("Ordinary deletion dispatched a physical effect without a backend", args)
			}
			return j.New("host", "cleanup-http", "calls", []any{}), nil
		default:
			return original(ctx, action, user, args)
		}
	}
	for _, item := range []struct{ user, id, source string }{{"user-1", "own", "upload"}, {"clara", "shared", "tool"}, {"clara", "private", "upload"}, {"user-2", "foreign", "tool"}, {"user-1", "protected-media", "tool"}} {
		_, err := h.media.Publish(filepath.Join(h.root, "users", item.user, "assets"), bytes.NewBufferString("pixels"), media.Record{"id": item.id, "filename": item.id + ".png", "mimeType": "image/png", "source": item.source, "provenance": media.Record{"tool": "generate_image"}}, 1000)
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, step := range []struct {
		user, id string
		status   int
	}{{"user-2", "shared", 404}, {"user-1", "foreign", 404}, {"user-1", "private", 404}, {"user-1", "protected-media", 409}, {"user-1", "own", 200}, {"user-1", "shared", 200}, {"user-1", "own", 404}} {
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest("DELETE", "/api/media/"+step.id, nil), step.user, false) || w.Code != step.status {
			t.Fatalf("DELETE %s as %s: %d %s", step.id, step.user, w.Code, w.Body.String())
		}
	}
	for _, item := range []struct {
		user, id string
		present  bool
	}{{"user-1", "own", false}, {"clara", "shared", false}, {"clara", "private", true}, {"user-2", "foreign", true}, {"user-1", "protected-media", true}} {
		value, err := h.media.Run(media.Record{"op": "asset", "directory": filepath.Join(h.root, "users", item.user, "assets"), "id": item.id})
		if err != nil || (orderedMedia(value) != nil) != item.present {
			t.Fatal("Deletion crossed ownership or pending-reference boundaries", item, value, err)
		}
	}
}

func TestMediaCleanupSchedulesNativeRetriesAndStopsWithoutASecondTimer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var attempts atomic.Int64
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "users"), 0700); err != nil {
			t.Fatal(err)
		}
		h := New(root, t.TempDir(), "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
			if action == "jobProvider" {
				attempts.Add(1)
				return nil, errors.New("Controlled provider host is unavailable")
			}
			return j.New("active", []any{}), nil
		})
		defer h.Close()
		h.startMediaCleanup()
		h.startMediaCleanup()
		synctest.Wait()
		if attempts.Load() != 1 {
			t.Fatal("Startup skipped cleanup or scheduled two owners", attempts.Load())
		}
		time.Sleep(30 * time.Second)
		synctest.Wait()
		if attempts.Load() != 2 {
			t.Fatal("Unavailable cleanup did not retry after thirty seconds", attempts.Load())
		}
		h.stopMediaCleanup()
		time.Sleep(time.Minute)
		synctest.Wait()
		if attempts.Load() != 2 || h.mediaCleanupEnabled.Load() {
			t.Fatal("Cleanup continued after shutdown", attempts.Load())
		}
	})
}

func TestMediaCleanupRestoresEnabledOwnerButCannotReplayAnOldStartAfterStop(t *testing.T) {
	root := t.TempDir()
	original := New(root, t.TempDir(), "user-1", nil)
	original.startMediaCleanup()
	checkpoint := original.mediaCheckpoint()
	original.Close()
	replacement := New(root, t.TempDir(), "user-1", nil)
	defer replacement.Close()
	if err := replacement.observeMedia(checkpoint); err != nil {
		t.Fatal(err)
	}
	if !replacement.mediaCleanupEnabled.Load() {
		t.Fatal("Core replacement forgot cleanup enabled by the surviving host")
	}
	replacement.stopMediaCleanup()
	if err := replacement.observeMedia(checkpoint); err != nil {
		t.Fatal(err)
	}
	if replacement.mediaCleanupEnabled.Load() || replacement.mediaCleanupDone != nil {
		t.Fatal("A stale observation resurrected a stopped cleanup owner")
	}
}

func TestMediaCleanupLifecycleDoesNotBootstrapUnavailableApplicationStorage(t *testing.T) {
	root := filepath.Join(t.TempDir(), "unavailable", ".clara")
	h := New(root, t.TempDir(), "user-1", nil)
	defer h.Close()
	for _, op := range []string{"cleanup-start", "cleanup-stop", "history-start", "history-stop"} {
		reply := h.privateDomainCall(t.Context(), j.New("domain", "media", "request", j.New("op", op), "media", h.mediaCheckpoint()))
		if reply.Has("error") || reply.Get("next") != nil || objectValue(reply.Get("media")).Get("cleanupEnabled") != (op == "cleanup-start") {
			t.Fatal("Readiness or quiescence required unavailable application storage", op, string(j.Encode(reply)))
		}
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("Cleanup readiness bootstrapped unavailable storage", err)
	}
}
