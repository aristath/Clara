package domains

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The codec child is controlled; catalogue, publication and receipts are real.
func controlledCodec(t *testing.T) (appRoot, marker, gate string) {
	t.Helper()
	appRoot = t.TempDir()
	marker, gate = filepath.Join(appRoot, "executions"), filepath.Join(appRoot, "release")
	png, err := filepath.Abs("../../media/testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }
	ffmpeg, ffprobe := filepath.Join(appRoot, "ffmpeg"), filepath.Join(appRoot, "ffprobe")
	for path, source := range map[string]string{
		ffmpeg:  "#!/bin/sh\nprintf x >> " + quote(marker) + "\nwhile [ ! -f " + quote(gate) + " ]; do /usr/bin/sleep 0.01; done\nfor output; do :; done\nif [ \"$output\" = pipe:1 ]; then /usr/bin/cat " + quote(png) + "; else /usr/bin/cp " + quote(png) + " \"$output\"; fi\n",
		ffprobe: "#!/bin/sh\nprintf '%s' '{\"streams\":[{\"codec_type\":\"video\",\"duration\":2,\"width\":4,\"height\":4,\"avg_frame_rate\":\"24/1\"}]}'\n",
	} {
		if err := os.WriteFile(path, []byte(source), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(appRoot, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appRoot, "data/runtime.json"), j.Encode(j.New("media", j.New("ffmpeg", ffmpeg, "ffprobe", ffprobe))), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir())

	t.Cleanup(func() { _ = os.WriteFile(gate, []byte("continue"), 0600) })
	return
}

func codecOwner(t *testing.T, root, appRoot string) (*Handler, *ExecutionProvider) {
	t.Helper()
	var h *Handler
	p := NewExecutionProvider(root, func(ctx context.Context, action, user string, args any) (any, error) {
		return h.mediaCodec(ctx, objectValue(args).Copy().Merge(j.New("command", "start", "user", user))), nil
	})
	h = New(root, appRoot, "user-1", p.Call)
	t.Cleanup(func() {
		h.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := p.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	return h, p
}

func TestMediaContinuationWaitsForItsOriginalExecutorWithoutReplaying(t *testing.T) {
	calls := []string{}
	h := New(t.TempDir(), contextApp(t), "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		calls = append(calls, stringValue(q.Get("command")))
		if action != "jobProvider" || user != "user-1" || q.Get("host") != "original" {
			t.Error("Retained codec lost its original owner", action, user, string(j.Encode(q)))
		}
		return j.New("status", "replaced"), nil
	})
	defer h.Close()
	input := j.New("domain", "media-processing-step", "user", "user-1", "callId", "accepted", "executionHost", "original", "request", j.New("op", "extract-frame", "id", "clip"))
	reply := h.mediaProcessingStep(t.Context(), input)
	if len(calls) != 1 || calls[0] != "status" || contextNumber(reply.Get("delay")) != 250 || reply.Get("error") == nil || !j.DeepEqual(reply.Get("next"), input) {
		t.Fatal("Unavailable executor did not preserve its accepted media request", calls, string(j.Encode(reply)))
	}
}

func TestNativeCodecCoalescesWithoutNodeAndKeepsItsReceiptThroughCoreReplacement(t *testing.T) {
	root := t.TempDir()
	appRoot, marker, gate := controlledCodec(t)
	var current atomic.Pointer[Handler]
	p := NewExecutionProvider(root, func(ctx context.Context, action, user string, args any) (any, error) {
		if action != "mediaCodec" {
			t.Errorf("Codec attempted a retired callback: %s", action)
		}
		return current.Load().mediaCodec(ctx, objectValue(args).Copy().Merge(j.New("command", "start", "user", user))), nil
	})
	h := New(root, appRoot, "user-1", p.Call)
	current.Store(h)
	t.Cleanup(func() {
		current.Load().Close()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := p.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	t.Cleanup(func() { _ = os.WriteFile(gate, []byte("continue"), 0600) })
	source, err := os.ReadFile("../../media/testdata/processing/clip-a.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.media.Publish(filepath.Join(root, "users/user-1/assets"), bytes.NewReader(source), media.Record{"id": "clip", "filename": "clip.mp4", "mimeType": "video/mp4", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	input := j.New("job", j.New("owner", j.New("userId", "user-1")), "operation", "tool-effect", "effect", j.New("kind", "media-process", "request", j.New("op", "extract-frame", "id", "clip", "frame", "first")))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	result := make(chan *j.Object, 1)
	go func() {
		reply, err := p.calls.request("user-1", j.New("command", "start", "id", "original-codec", "input", input))
		if err != nil {
			result <- j.New("error", err.Error())
			return
		}
		result <- reply
	}()
	for {
		if data, _ := os.ReadFile(marker); len(data) == 1 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("Native codec never reached its controlled child")
		case <-time.After(time.Millisecond):
		}
	}
	// A second retained invocation joins the same codec rather than launching it.
	if _, err := p.calls.request("user-1", j.New("command", "start", "id", "same-derivation", "input", input)); err != nil {
		t.Fatal(err)
	}
	for {
		h.codecMu.Lock()
		joined := len(h.codecHandles) == 2
		h.codecMu.Unlock()
		if joined {
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Second invocation never joined the original codec")
		}
	}
	other := h.mediaScope("user-2")
	other["op"], other["id"], other["frame"] = "extract-frame", "clip", "first"
	if _, err := h.processMedia(ctx, "user-2", other); err == nil {
		t.Fatal("A coalesced codec leaked private media across profiles")
	}
	if err := os.WriteFile(gate, []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-result:
		if reply.Has("error") {
			t.Fatal(reply)
		}
	case <-ctx.Done():
		t.Fatal("Original codec did not finish")
	}
	var original *j.Object
	for {
		value, err := p.calls.request("user-1", j.New("command", "status", "id", "original-codec"))
		if err != nil {
			t.Fatal(err)
		}
		if value.Get("status") == "done" {
			original = value
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal(ctx.Err())
		}
	}
	if original.Get("failure") != nil || !strings.HasPrefix(stringValue(original.Get("value")), "video-frame-") {
		t.Fatal("Native codec lost its accepted output", original)
	}
	for {
		value, err := p.calls.request("user-1", j.New("command", "status", "id", "same-derivation"))
		if err != nil {
			t.Fatal(err)
		}
		if value.Get("status") == "done" {
			if !j.DeepEqual(value.Get("value"), original.Get("value")) || value.Has("failure") {
				t.Fatal("Coalesced observer lost the result", value)
			}
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal(ctx.Err())
		}
	}
	h.Close()
	replacement := New(root, appRoot, "user-1", p.Call)
	current.Store(replacement)
	if err := replacement.restoreObservations(ctx); err != nil {
		t.Fatal(err)
	}
	retained, err := p.calls.request("user-1", j.New("command", "start", "id", "original-codec", "input", input))
	if err != nil || !j.DeepEqual(retained.Get("value"), original.Get("value")) {
		t.Fatal("Replacement lost the original receipt", retained, err)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "x" {
		t.Fatal("A codec was replayed instead of retaining its output", string(data), err)
	}
	for _, id := range []string{"original-codec", "same-derivation"} {
		receipt, err := p.calls.request("user-1", j.New("command", "status", "id", id))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := p.calls.request("user-1", j.New("command", "ack", "id", id, "receipt", receipt.Get("receipt"))); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRetainedCodecKeepsCleanupPendingUntilWorkspacePermissionsRecover(t *testing.T) {
	root := t.TempDir()
	app, marker, gate := controlledCodec(t)
	h, p := codecOwner(t, root, app)
	t.Cleanup(func() { _ = os.WriteFile(gate, []byte("release"), 0600) })
	source, err := os.ReadFile("../../media/testdata/processing/clip-a.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.media.Publish(filepath.Join(root, "users/user-1/assets"), bytes.NewReader(source), media.Record{"id": "clip", "filename": "clip.mp4", "mimeType": "video/mp4", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	input := j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", "user-1")), "effect", j.New("kind", "media-process", "request", j.New("op", "extract-frame", "id", "clip", "frame", "first")))
	if _, err := p.calls.request("user-1", j.New("command", "start", "id", "cleanup-original", "input", input)); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		if data, _ := os.ReadFile(marker); len(data) == 1 {
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Original codec never started")
		}
	}
	fds, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	workspace := ""
	for _, fd := range fds {
		path, _ := os.Readlink(filepath.Join("/proc/self/fd", fd.Name()))
		if strings.Contains(path, "/clara-media-") && strings.HasSuffix(path, "/frame.png") {
			workspace = filepath.Dir(path)
			break
		}
	}
	if workspace == "" {
		t.Fatal("Original codec output handle was not retained")
	}
	t.Cleanup(func() { _ = os.Chmod(workspace, 0700) })
	if err := os.Chmod(workspace, 0500); err != nil {
		t.Fatal(err)
	}
	if _, err := p.calls.request("user-1", j.New("command", "cancel", "id", "cleanup-original")); err != nil {
		t.Fatal(err)
	}
	for h.mediaActive.Load() != 0 {
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Cancelled codec did not reap its child")
		}
	}
	held, err := p.calls.request("user-1", j.New("command", "status", "id", "cleanup-original"))
	if err != nil || held.Get("status") != "running" {
		t.Fatal("Failed cleanup was acknowledged before repair", held, err)
	}
	if _, err := os.Stat(workspace); err != nil {
		t.Fatal("Failed cleanup lost its original workspace", err)
	}
	observer, stop := context.WithTimeout(ctx, 10*time.Millisecond)
	_, observeErr := p.Call(observer, "jobProvider", "user-1", j.New("command", "wait", "id", "cleanup-original"))
	stop()
	if !errors.Is(observeErr, context.DeadlineExceeded) {
		t.Fatal("Interrupted observer did not detach from retained cleanup", observeErr)
	}
	if err := os.Chmod(workspace, 0700); err != nil {
		t.Fatal(err)
	}
	for {
		held, err = p.calls.request("user-1", j.New("command", "status", "id", "cleanup-original"))
		if err != nil {
			t.Fatal(err)
		}
		if held.Get("status") == "done" {
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Original cleanup did not recover")
		}
	}
	if _, err := os.Stat(workspace); !os.IsNotExist(err) {
		t.Fatal("Repaired cleanup left the temporary workspace", err)
	}
	if data, _ := os.ReadFile(marker); string(data) != "x" {
		t.Fatal("Cleanup replayed the codec", string(data))
	}
	if _, err := p.calls.request("user-1", j.New("command", "ack", "id", "cleanup-original", "receipt", held.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}
