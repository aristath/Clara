package domains

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeServiceStartupIsIndependentAndCannotReopenStoppedOwners(t *testing.T) {
	blocked := make(chan struct{})
	var entered sync.Once
	h := New(t.TempDir(), contextApp(t), "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "jobProvider" {
			entered.Do(func() { close(blocked) })
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return j.New(), nil
	})
	defer h.Close()
	h.StartServices()
	select {
	case <-blocked:
	case <-time.After(3 * time.Second):
		t.Fatal("Execution readiness was never attempted")
	}
	deadline := time.Now().Add(time.Second)
	for !h.mediaCleanupEnabled.Load() {
		if time.Now().After(deadline) {
			t.Fatal("Unavailable execution blocked healthy media cleanup startup")
		}
		time.Sleep(time.Millisecond)
	}
	stopped := make(chan struct{})
	go func() { h.stopServiceStarts(); h.stopMediaCleanup(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("Shutdown did not interrupt the delayed readiness handshake")
	}
	h.StartServices()
	if h.mediaCleanupEnabled.Load() {
		t.Fatal("Late startup reopened a stopped owner")
	}
}

func TestApplicationDrainFinishesAcceptedCodecAndItsRetainedPublication(t *testing.T) {
	app, marker, gate := controlledCodec(t)
	h, provider := codecOwner(t, t.TempDir(), app)
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	h.ConfigureNotifications(filepath.Join(app, "missing-credentials"), nil)
	source, err := os.ReadFile("../../media/testdata/processing/clip-a.mp4")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.media.Publish(filepath.Join(h.root, "users/user-1/assets"), bytes.NewReader(source), media.Record{"id": "clip", "filename": "clip.mp4", "mimeType": "video/mp4", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	request := h.mediaScope("user-1")
	request["op"], request["id"], request["frame"] = "extract-frame", "clip", "first"
	finished := make(chan error, 1)
	go func() { _, err := h.processMedia(ctx, "user-1", request); finished <- err }()
	for {
		if data, _ := os.ReadFile(marker); len(data) == 1 {
			break
		}
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Accepted codec did not start")
		}
	}
	h.StartServices()
	drained := make(chan error, 1)
	go func() { drained <- h.Drain(ctx) }()
	for !h.servicesStopped.Load() {
		if executionPause(ctx, time.Millisecond, nil) != nil {
			t.Fatal("Application drain did not quiesce service startup")
		}
	}
	select {
	case err := <-drained:
		t.Fatal("Application drain abandoned its accepted codec", err)
	default:
	}
	if err := os.WriteFile(gate, []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal("Application shutdown cancelled useful media work", err)
		}
	case <-ctx.Done():
		t.Fatal("Accepted codec never returned", ctx.Err())
	}
	select {
	case err := <-drained:
		if err != nil {
			t.Fatal("Full application drain failed", err)
		}
	case <-ctx.Done():
		t.Fatal("Full application drain retained settled work", ctx.Err())
	}
	state, err := provider.Call(ctx, "domainObservations", "user-1", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range values(objectValue(state).Get("active")) {
		if objectValue(frame).Get("domain") == "media-processing-step" {
			t.Fatal("Drain lost a pending media publication", string(j.Encode(frame)))
		}
	}
	h.StartServices()
	h.StartObservability()
	h.StartAudio()
	h.StartChatRecall()
	h.StartAutomations()
	h.StartCalendarSync()
	h.StartThinking()
	h.StartSoul()
	if h.startChatQueue(nil) != nil {
		t.Fatal("A late native caller reopened the drained chat queue")
	}
	if _, err := h.notificationRuntime(ctx, "start"); err == nil {
		t.Fatal("A late native caller reopened the drained notification sender")
	}
	if h.mediaActive.Load() != 0 || h.mediaCleanupEnabled.Load() || h.compactor != nil || h.chatQueue != nil || h.heartbeat.cancel != nil || !h.audioQuiescing.Load() || !h.recallStopped || h.thinking != nil || h.soul != nil || h.automationService != nil {
		t.Fatal("Stopped application services reopened after drain")
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "x" {
		t.Fatal("Application drain repeated the accepted codec", string(data), err)
	}
}
