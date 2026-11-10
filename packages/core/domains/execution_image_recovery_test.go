package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Hold only the physical process below the real retained receipt owner. This
// preserves the TS provider's late successful return without pretending a
// cancelled OS process reports success. Canonical image publication stays real.
type heldNativeImage struct {
	h        *Handler
	provider *ExecutionProvider
	x        *executionRuntime
	input    *j.Object
	accepted chan context.Context
	release  func()
	starts   atomic.Int32
	failure  string
}

func newHeldNativeImage(t *testing.T) *heldNativeImage {
	t.Helper()
	h, provider, _ := nativeManualFixture(t, "await finish({ok:true});")
	effects := h.effect
	h.effect = func(ctx context.Context, action, user string, input any) (any, error) {
		if action == "conversationChanges" {
			return j.New(), nil
		}
		return effects(ctx, action, user, input)
	}
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	x, err := h.executionOwner(t.Context(), j.New("executionHost", provider.id))
	if err != nil {
		t.Fatal(err)
	}
	held := make(chan struct{})
	f := &heldNativeImage{h: h, provider: provider, x: x, accepted: make(chan context.Context, 1), release: sync.OnceFunc(func() { close(held) })}
	t.Cleanup(f.release)
	original := provider.calls.execute
	provider.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		effect := objectValue(input.Get("effect"))
		if effect.Get("kind") != "playbook-process" {
			return original(ctx, input, call)
		}
		f.starts.Add(1)
		f.accepted <- ctx
		<-held
		request := objectValue(effect.Get("request"))
		if f.failure != "" {
			code := 1
			return j.New("value", wireObject(process.Result{ExitCode: &code, StdoutBytes: j.Encode(j.New("error", f.failure, "outcomeUnknown", false))}))
		}
		directory := stringValue(request.Get("cwd"))
		path := filepath.Join(directory, "output.png")
		pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
		if err := os.WriteFile(path, pixels, 0600); err != nil {
			return j.New("failure", j.New("message", err.Error()))
		}
		code := 0
		return j.New("value", wireObject(process.Result{ExitCode: &code, StdoutBytes: j.Encode(j.New("path", path, "mimeType", "image/png", "job_id", filepath.Base(directory), "parameters", j.New("seed", 42)))}))
	}
	f.input = j.New("name", "image_render", "callId", "original", "args", j.New("operation", "generate", "prompt", "Controlled image", "model_id", "controlled-image", "filename", "controlled.png", "alt", "Controlled image",
		"pipeline", j.New("id", "controlled", "render", "controlled-render.sh", "sources", j.New("controlled-render.sh", "exit 71\n")), "settings", j.New("model_id", "controlled-image"), "parameters", j.New("prompt", "Controlled image")),
		"owner", j.New("userId", "user-1", "runId", "origin", "workspace", h.root), "resources", []any{"test:gpu"}, "dependencies", []any{})
	if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := x.host.Discover(filepath.Join(h.root, "users"), []any{"user-1"}); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestNativeConversationClearRetainsLateImageOutcomesWithoutResumingDiscardedContext(t *testing.T) {
	for _, messageBound := range []bool{false, true} {
		for _, failed := range []bool{false, true} {
			t.Run(map[bool]string{false: "session", true: "message"}[messageBound]+map[bool]string{false: "/success", true: "/failure"}[failed], func(t *testing.T) {
				f := newHeldNativeImage(t)
				if failed {
					f.failure = "Accepted failure"
				}
				fields := j.New("directory", filepath.Join(f.h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Failure context")
				if _, err := f.h.conversationMutation(t.Context(), "user-1", fields, "create"); err != nil {
					t.Fatal(err)
				}
				message, err := f.h.conversationMutation(t.Context(), "user-1", fields.Copy().Merge(j.New("role", "assistant", "content", conversations.NormalizeContent("A source being removed"))), "append")
				if err != nil {
					t.Fatal(err)
				}
				owner := objectValue(f.input.Get("owner"))
				owner.Set("sessionId", "chat")
				owner.Set("runId", "old-run")
				if messageBound {
					owner.Set("messageId", objectValue(message).Get("id"))
				}
				profile, err := f.x.profile("user-1")
				if err != nil {
					t.Fatal(err)
				}
				job, err := profile.Enqueue(f.input)
				if err != nil {
					t.Fatal(err)
				}
				if err := profile.Tick(); err != nil {
					t.Fatal(err)
				}
				var physical context.Context
				select {
				case physical = <-f.accepted:
				case <-time.After(3 * time.Second):
					t.Fatal("original process was not accepted")
				}
				if cleared, err := f.h.conversationMutation(t.Context(), "user-1", fields, "clear"); err != nil || cleared != true {
					t.Fatal("clear waited for or lost the accepted action", cleared, err)
				}
				select {
				case <-physical.Done():
				case <-time.After(3 * time.Second):
					t.Fatal("clear did not cancel its original accepted process")
				}
				if _, err := f.h.conversationMutation(t.Context(), "user-1", fields.Copy().Merge(j.New("role", "user", "content", conversations.NormalizeContent("A newer conversation after the clear"))), "append"); err != nil {
					t.Fatal(err)
				}
				f.release()
				current, err := profile.Wait(t.Context(), stringValue(job.Get("id")))
				result := objectValue(current.Get("result"))
				if err != nil || f.starts.Load() != 1 || failed && (result.Get("ok") != false || result.Get("text") != "Accepted failure") || !failed && !j.DeepEqual(result, predecessorImageResult(stringValue(job.Get("id")), context.Canceled.Error())) {
					t.Fatal("clear lost or repeated the late accepted result", err, f.starts.Load(), string(j.Encode(current)))
				}
				if replay, err := profile.Enqueue(f.input); err != nil || replay.Get("id") != job.Get("id") {
					t.Fatal("clear allowed the original action to be repeated", err, string(j.Encode(replay)))
				}
				if failures, err := f.x.jobCall("user-1", "failures", "chat"); err != nil || len(values(failures)) != 0 {
					t.Fatal("late outcome resumed discarded conversation context", err, string(j.Encode(failures)))
				}
				read := f.h.conversations.Call(j.New("op", "read", "directory", fields.Get("directory"), "id", "chat"), nil)
				messages := values(objectValue(objectValue(read.Get("value")).Get("chat")).Get("messages"))
				if read.Has("error") || len(messages) != 1 || objectValue(messages[0]).Get("role") != "user" {
					t.Fatal("late outcome restored discarded messages", string(j.Encode(read)))
				}
			})
		}
	}
}

func predecessorImageResult(id, displayError string) *j.Object {
	warning := ""
	display := j.New("ok", true)
	if displayError != "" {
		display = j.New("ok", false, "error", displayError)
		warning = "\nThe media was saved successfully, but automatic phone display delivery failed: " + displayError + ". Do not regenerate it to retry display delivery."
	}
	return j.New("ok", true, "text", "Generated image. Clara attaches the saved image to the chat automatically; do not repeat the image as Markdown.\nImage URL: /api/assets/"+id+"\nAsset ID: "+id+"\nImage job: "+id+warning,
		"attachments", []any{j.New("assetId", id, "alt", "Controlled image")}, "data", j.New("asset_id", id, "url", "/api/assets/"+id, "image_job_id", id, "display", display))
}

func TestNativeExecutionPendingStopSurvivesCoreReplacementWithoutDispatchingQueuedWork(t *testing.T) {
	f := newHeldNativeImage(t)
	profile, err := f.x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	first, err := profile.Enqueue(f.input)
	if err != nil {
		t.Fatal(err)
	}
	if err := profile.Tick(); err != nil {
		t.Fatal(err)
	}
	var physical context.Context
	select {
	case physical = <-f.accepted:
	case <-time.After(3 * time.Second):
		t.Fatal("original image process was not accepted")
	}
	next := objectValue(j.Clone(f.input))
	next.Set("callId", "queued-successor")
	second, err := profile.Enqueue(next)
	if err != nil || second.Get("status") != "queued" {
		t.Fatal("successor did not wait for the original resource", err, second)
	}
	stop := j.New("domain", "execution-host", "command", "stop", "user", "user-1", "executionHost", f.provider.id, "callId", "pending-stop")
	f.provider.observations.observe(j.New("pending", stop))
	original := make(chan *j.Object, 1)
	go func() { original <- f.h.executionCall(t.Context(), stop) }()
	select {
	case <-physical.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("stop did not reach the accepted process")
	}
	f.h.Close()
	if reply := <-original; reply.Get("retryable") != true {
		t.Fatal("replaced stop lost its recovery continuation", string(j.Encode(reply)))
	}
	h := New(f.h.root, f.h.appRoot, "user-1", f.provider.Call)
	t.Cleanup(h.Close)
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	recovered := make(chan *j.Object, 1)
	go func() { recovered <- h.executionCall(t.Context(), stop) }()
	deadline := time.Now().Add(3 * time.Second)
	for {
		h.executionMu.Lock()
		x := h.execution
		h.executionMu.Unlock()
		if x != nil && !x.host.Idle() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement did not adopt the original execution lifetime")
		}
		time.Sleep(time.Millisecond)
	}
	if f.starts.Load() != 1 {
		t.Fatal("pending stop dispatched queued work", f.starts.Load())
	}
	select {
	case reply := <-recovered:
		t.Fatal("replacement stop finished before accepted work settled", string(j.Encode(reply)))
	default:
	}
	f.release()
	select {
	case reply := <-recovered:
		if reply.Has("error") || reply.Get("result") != true {
			t.Fatal("pending stop did not recover", string(j.Encode(reply)))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("pending stop did not settle after the original result")
	}
	for id, status := range map[string]string{stringValue(first.Get("id")): "succeeded", stringValue(second.Get("id")): "queued"} {
		row, err := h.jobCall("user-1", "get", id)
		if err != nil || objectValue(row).Get("status") != status {
			t.Fatal("stop changed original or queued work", id, err, string(j.Encode(row)))
		}
		if status == "succeeded" && !j.DeepEqual(objectValue(row).Get("result"), predecessorImageResult(id, conversations.ErrJobShutdown.Error())) {
			t.Fatal("replacement lost the original late accepted image", string(j.Encode(row)))
		}
	}
	if f.starts.Load() != 1 {
		t.Fatal("replacement stop executed queued work", f.starts.Load())
	}
	f.provider.observations.observe(j.New("settled", "pending-stop"))
	if reply := h.executionCall(t.Context(), j.New("command", "start", "user", "user-1", "executionHost", f.provider.id)); reply.Has("error") {
		t.Fatal("explicit restart failed", string(j.Encode(reply)))
	}
	completed := h.executionCall(t.Context(), j.New("command", "dispatch", "user", "user-1", "executionHost", f.provider.id, "input", next))
	if row := objectValue(completed.Get("result")); completed.Has("error") || row.Get("id") != second.Get("id") || row.Get("status") != "succeeded" || f.starts.Load() != 2 {
		t.Fatal("explicit restart lost or repeated the queued successor", f.starts.Load(), string(j.Encode(completed)))
	}
}

func TestNativeExecutionRetainsLateImageSuccessAfterCancelOrShutdown(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel", true: "shutdown"}[shutdown], func(t *testing.T) {
			f := newHeldNativeImage(t)
			profile, err := f.x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			job, err := profile.Enqueue(f.input)
			if err != nil {
				t.Fatal(err)
			}
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			var physical context.Context
			select {
			case physical = <-f.accepted:
			case <-time.After(3 * time.Second):
				t.Fatal("original image process was not accepted")
			}
			settled := make(chan error, 1)
			if shutdown {
				go func() { settled <- f.x.host.Stop(t.Context()) }()
			} else {
				go func() { _, err := profile.Cancel(t.Context(), stringValue(job.Get("id"))); settled <- err }()
			}
			select {
			case <-physical.Done():
			case <-time.After(3 * time.Second):
				t.Fatal("cancellation did not reach the accepted physical process")
			}
			if shutdown {
				if !errors.Is(context.Cause(physical), conversations.ErrJobShutdown) {
					t.Fatal("shutdown lost its original cause", context.Cause(physical))
				}
				if _, err := profile.Enqueue(f.input.Copy().Merge(j.New("callId", "late"))); !errors.Is(err, conversations.ErrJobShutdown) {
					t.Fatal("shutdown accepted later work", err)
				}
			}
			select {
			case err := <-settled:
				t.Fatal("drain released an uninterruptible accepted process", err)
			default:
			}
			f.release()
			select {
			case err := <-settled:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("original accepted result did not settle")
			}
			value, err := f.x.jobCall("user-1", "get", job.Get("id"))
			current := objectValue(value)
			warning := context.Canceled.Error()
			if shutdown {
				warning = conversations.ErrJobShutdown.Error()
			}
			if err != nil || current.Get("status") != "succeeded" || !j.DeepEqual(current.Get("result"), predecessorImageResult(stringValue(job.Get("id")), warning)) || f.starts.Load() != 1 {
				t.Fatal("late accepted image result changed or was repeated", err, f.starts.Load(), string(j.Encode(current)))
			}
		})
	}
}
