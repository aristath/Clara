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
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestLibraryDeletionCancelsOnlyItsConsumersAndWaitsForSettlement(t *testing.T) {
	for _, mode := range []string{"queued", "running", "disconnected"} {
		t.Run(mode, func(t *testing.T) {
			h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Deletion invoked inference") })
			h.ConfigureExecution(nil)
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				if action == "playbookReferences" {
					return []any{}, nil
				}
				return original(ctx, action, user, args)
			}
			directory := filepath.Join(h.root, "users", "user-1", "assets")
			const target = "11111111-1111-1111-1111-111111111111"
			if _, err := h.media.Publish(directory, bytes.NewBufferString("pixels"), media.Record{"id": target, "filename": "photo.png", "mimeType": "image/png", "source": "upload"}, 1000); err != nil {
				t.Fatal(err)
			}
			started, cancelled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
			t.Cleanup(func() { onceRelease(release) })
			var executions atomic.Int32
			x := &executionRuntime{handler: h, node: "queue-provider"}
			x.host = conversations.NewJobHost(&h.conversations, conversations.JobEffects{Execute: func(ctx context.Context, job *j.Object) (any, error) {
				if job.Get("callId") == "unrelated" {
					return j.New("ok", true, "text", "Unrelated work continued"), nil
				}
				executions.Add(1)
				close(started)
				<-ctx.Done()
				close(cancelled)
				<-release // A physical consumer has not finished until this returns.
				return j.New("ok", true, "text", "Late accepted result", "attachments", []any{j.New("assetId", target)}), nil
			}}, j.New(), 8)
			h.execution = x
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			request := j.New("name", "controlled", "callId", "consumer", "args", j.New("image", target), "owner", j.New("userId", "user-1", "runId", "consumer", "workspace", h.root), "resources", []any{}, "dependencies", []any{})
			job, err := profile.Enqueue(request)
			if err != nil {
				t.Fatal(err)
			}
			if mode != "queued" {
				if err := profile.Tick(); err != nil {
					t.Fatal(err)
				}
				select {
				case <-started:
				case <-time.After(3 * time.Second):
					t.Fatal("Consumer did not start")
				}
			}
			unrelated, err := profile.Enqueue(request.Copy().Merge(j.New("callId", "unrelated", "args", j.New("image", "another-photo"))))
			if err != nil {
				t.Fatal(err)
			}
			denied := httptest.NewRecorder()
			h.Serve(denied, httptest.NewRequest("DELETE", "/api/media/"+target, nil), "user-2", false)
			if denied.Code != 404 {
				t.Fatal("Another user could delete the protected target", denied.Code)
			}
			current, err := h.jobCall("user-1", "getMetadata", job.Get("id"))
			if err != nil || objectValue(current).Get("cancelRequested") == true {
				t.Fatal("An unauthorized deletion cancelled work", current, err)
			}
			ctx, disconnect := context.WithCancel(t.Context())
			defer disconnect()
			finished := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				w := httptest.NewRecorder()
				h.Serve(w, httptest.NewRequest("DELETE", "/api/media/"+target, nil).WithContext(ctx), "user-1", false)
				finished <- w
			}()
			if mode != "queued" {
				select {
				case <-cancelled:
				case <-time.After(3 * time.Second):
					t.Fatal("Deletion did not cancel the consumer")
				}
				if _, err := os.Stat(filepath.Join(directory, target+".meta.json")); err != nil {
					t.Fatal("Media deleted before its consumer settled", err)
				}
				if _, err := os.Stat(filepath.Join(directory, ".deletions", target+".json")); err != nil {
					t.Fatal("Cancellation was not preceded by durable deletion intent", err)
				}
				if mode == "disconnected" {
					disconnect()
					<-finished
				}
				onceRelease(release)
			}
			if mode != "disconnected" {
				select {
				case w := <-finished:
					if w.Code != 200 {
						t.Fatalf("Deletion failed: %d %s", w.Code, w.Body.String())
					}
				case <-time.After(5 * time.Second):
					t.Fatal("Deletion remained blocked after cancellation")
				}
			}
			deadline := time.Now().Add(5 * time.Second)
			for {
				_, err := os.Stat(filepath.Join(directory, ".deletions", target+".json"))
				if os.IsNotExist(err) {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("Deletion did not complete independently of the HTTP observer", err)
				}
				time.Sleep(10 * time.Millisecond)
			}
			if _, err := h.media.Run(media.Record{"op": "publication-record", "directory": directory, "id": target}); !errors.Is(err, media.ErrPublicationDeleted) {
				t.Fatal("Deleted output could be republished by its old operation", err)
			}
			current, err = h.jobCall("user-1", "getMetadata", job.Get("id"))
			if err != nil || !executionTerminal(objectValue(current)) {
				t.Fatal("Consumer remained unfinished", current, err)
			}
			current, err = h.jobCall("user-1", "getMetadata", unrelated.Get("id"))
			if err != nil || objectValue(current).Get("cancelRequested") == true || !containsString([]string{"queued", "running", "succeeded"}, stringValue(objectValue(current).Get("status"))) {
				t.Fatal("Deletion changed unrelated work", current, err)
			}
			if mode == "queued" && executions.Load() != 0 {
				t.Fatal("Queued work ran instead of being cancelled")
			}
		})
	}
}

func TestLibraryDeletionCancelsAnActiveDirectTool(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Deletion invoked inference") })
	h.ConfigureExecution(nil)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "playbookReferences" {
			return []any{}, nil
		}
		return original(ctx, action, user, args)
	}
	const id = "44444444-4444-4444-4444-444444444444"
	if _, err := h.media.Publish(filepath.Join(h.root, "users", "user-1", "assets"), bytes.NewBufferString("pixels"), media.Record{"id": id, "filename": "photo.png", "mimeType": "image/png", "source": "upload"}, 1000); err != nil {
		t.Fatal(err)
	}
	x, err := h.bindChatExecution(t.Context(), "user-1", j.New())
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	frame := toolInvocationFrame("user-1", "chat_read_file", j.New("path", id), j.New("callId", "direct-reader"))
	if err := x.retainInvocationFrame(t.Context(), "user-1", frame); err != nil {
		t.Fatal(err)
	}
	started, stopped, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { onceRelease(release) })
	go func() {
		defer close(done)
		_, _ = profile.RunDirect(t.Context(), "direct-reader", func(call context.Context) (any, error) {
			close(started)
			<-call.Done()
			close(stopped)
			<-release
			return h.retainToolReply(call, frame, fileReply(nil, context.Cause(call))), nil
		})
	}()
	<-started
	deleted := make(chan error, 1)
	go func() {
		_, err := h.deleteLibraryMedia(t.Context(), "user-1", id, nil)
		deleted <- err
	}()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("Deletion did not cancel the original direct invocation")
	}
	select {
	case err := <-deleted:
		t.Fatal("Deletion finished before direct work settled", err)
	default:
	}
	onceRelease(release)
	select {
	case err := <-deleted:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Deletion did not finish after direct tool cancellation")
	}
	<-done
}

func TestCompletedToolResultsDoNotBlockLibraryDeletion(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Deletion invoked inference") })
	const id = "22222222-2222-2222-2222-222222222222"
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "playbookReferences" {
			return []any{}, nil
		}
		value, err := original(ctx, action, user, args)
		if action == "domainObservations" && args == nil && err == nil {
			value = objectValue(value).Copy().Merge(j.New("active", []any{j.New("toolInvocation", j.New("user", "user-1", "name", "generate_image"), "completed", j.New("result", j.New("assetId", id)))}))
		}
		return value, err
	}
	if _, err := h.media.Publish(filepath.Join(h.root, "users", "user-1", "assets"), bytes.NewBufferString("pixels"), media.Record{"id": id, "filename": "photo.png", "mimeType": "image/png", "source": "upload"}, 1000); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("DELETE", "/api/media/"+id, nil), "user-1", false)
	if w.Code != 200 {
		t.Fatalf("Retained completed tool blocked deletion: %d %s", w.Code, w.Body.String())
	}
}

func TestLibraryDeletionRecoversCancellationOfQueuedPlaybooksAfterCoreReplacement(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `throw new Error("Deleted media work must never start");`)
	const id = "33333333-3333-3333-3333-333333333333"
	directory := filepath.Join(h.root, "users", "user-1", "assets")
	if _, err := h.media.Publish(directory, bytes.NewBufferString("pixels"), media.Record{"id": id, "filename": "photo.png", "mimeType": "image/png", "source": "upload"}, 1000); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"consumer", "unrelated"} {
		image := id
		if name == "unrelated" {
			image = "another-photo"
		}
		result := provider.records([]any{playbookRecord("admitManualExecution", j.New("queue", true, "run", j.New("id", name, "playbookId", "native-queue", "runAsUserId", "user-1", "mode", "manual", "inputs", j.New("image", image))))})
		if result.Has("failure") {
			t.Fatal(string(j.Encode(result)))
		}
	}
	result := provider.records([]any{
		playbookRecord("createPlaybookRun", j.New("id", "stale-run", "playbookId", "native-queue", "runAsUserId", "user-1", "status", "failed")),
		playbookRecord("upsertPlaybookRunStep", j.New("runId", "stale-run", "stepId", "unfinished", "stepType", "tool", "status", "waiting", "inputArtifacts", []any{j.New("assetId", id)})),
	})
	if result.Has("failure") {
		t.Fatal(string(j.Encode(result)))
	}
	refs, err := h.currentMediaReferences(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	value, err := h.media.Run(media.Record{"op": "begin-delete", "directory": directory, "usersDirectory": filepath.Join(h.root, "users"), "id": id, "cancelPending": true, "references": plainMedia(refs)})
	if deletion, ok := value.(*media.Deletion); err != nil || !ok || deletion == nil || !deletion.CancelPending {
		t.Fatal("Cancellation intent was not saved", value, err)
	}
	h.Close() // Lose the caller before cancellation starts; retain only its intent.
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	value, err = replacement.mediaRun(t.Context(), "user-1", "scan-deletions", media.Record{"usersDirectory": filepath.Join(h.root, "users")})
	if err != nil || len(value.([]media.Record)) != 1 {
		t.Fatal("Replacement lost the saved intent", value, err)
	}
	if !value.([]media.Record)[0]["deletion"].(*media.Deletion).CancelPending {
		t.Fatal("Replacement lost cancellation policy", value)
	}
	refs, err = replacement.currentMediaReferences(t.Context())
	if err != nil || !deletionReferences(value.([]media.Record)[0]["deletion"].(*media.Deletion), stringValue(objectValue(refs).Get("pending"))) {
		t.Fatal("Replacement lost the pending consumer", string(j.Encode(refs)), err)
	}
	if err := replacement.retryMediaDeletions(t.Context()); err != nil {
		t.Fatal("Recovered deletion failed", err)
	}
	for _, name := range []string{"consumer", "unrelated"} {
		value, err := provider.runtime.Read("getWorkItem", name)
		want := "cancelled"
		if name == "unrelated" {
			want = "queued"
		}
		if err != nil || objectValue(value).Get("status") != want {
			data, _ := os.ReadFile(filepath.Join(directory, ".deletions", id+".json"))
			t.Fatal("Recovered deletion changed the wrong playbook", name, value, err, string(data))
		}
	}
	value, err = provider.runtime.Read("getPlaybookRunStep", "stale-run", "unfinished")
	if err != nil || objectValue(value).Get("status") != "cancelled" {
		t.Fatal("Deletion left an unfinished step under a failed run", value, err)
	}
	if _, err := os.Stat(filepath.Join(directory, id+".meta.json")); !os.IsNotExist(err) {
		t.Fatal("Recovered deletion left the media behind", err)
	}
	if _, err := os.Stat(filepath.Join(directory, ".deletions", id+".json")); !os.IsNotExist(err) {
		t.Fatal("Recovered deletion left its completed intent behind", err)
	}
}
