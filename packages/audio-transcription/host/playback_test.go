package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func playerFixture(t *testing.T, dir string) {
	t.Helper()
	program := `#!/usr/bin/python3
import json,pathlib,sys,time,os
root=pathlib.Path(__file__).parent
with (root/'commands.jsonl').open('a') as f: f.write(json.dumps({'command':pathlib.Path(sys.argv[0]).name,'args':sys.argv[1:]})+'\n')
(root/'player.pid').write_text(str(os.getpid()))
if (root/'hold').exists(): time.sleep(30)
if pathlib.Path(sys.argv[0]).name=='pacat':
 with (root/'played.pcm').open('wb') as output:
  while True:
   chunk=os.read(0,8192)
   if not chunk: break
   output.write(chunk);output.flush()
`
	for _, name := range []string{"paplay", "pacat"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
}
func waitFile(t *testing.T, path string) []byte {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil && len(data) > 0 {
			return data
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("process did not produce %s", path)
	return nil
}
func TestPlaybackReservationAndScopedCancellation(t *testing.T) {
	r, _, dir := fixtureRuntime(t)
	playerFixture(t, dir)
	if err := os.WriteFile(filepath.Join(dir, "hold"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := r.ReservePlayback(context.Background(), "alice", "clip"); err != nil {
		t.Fatal(err)
	}
	if err := r.ReservePlayback(context.Background(), "bob", "other"); err == nil {
		t.Fatal("overlapping reservation")
	}
	done := make(chan error, 1)
	go func() {
		_, err := r.PlayFile(context.Background(), "alice", "clip", "/fixture.wav", []string{"jabra"}, 0.5)
		done <- err
	}()
	waitFile(t, filepath.Join(dir, "player.pid"))
	if err := r.SpeechVolume(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	updates := 0
	for _, v := range commands(t, dir) {
		row := v.(map[string]any)
		args := row["args"].([]any)
		if len(args) > 0 && args[0] == "set-sink-input-volume" {
			updates++
			if len(args) != 3 || args[1] != "9" || args[2] != "0" {
				t.Fatalf("volume changed another stream: %v", args)
			}
		}
	}
	if updates != 1 {
		t.Fatal("live volume was not applied")
	}
	r.StopPlayback("bob")
	if !r.PlaybackActive() {
		t.Fatal("another user stopped playback")
	}
	r.StopPlayback("alice")
	select {
	case err := <-done:
		if err == nil || err.Error() != "Playback stopped" {
			t.Fatalf("stop: %v", err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("player did not stop")
	}
	if r.PlaybackActive() {
		t.Fatal("reservation leaked")
	}
	if err := os.Remove(filepath.Join(dir, "hold")); err != nil {
		t.Fatal(err)
	}
	if err := r.ReservePlayback(context.Background(), "alice", "next"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.PlayFile(context.Background(), "alice", "next", "/fixture.wav", []string{"jabra"}, 0.5); err != nil {
		t.Fatal(err)
	}
	var playerArgs []any
	for _, v := range commands(t, dir) {
		row := v.(map[string]any)
		if row["command"] == "paplay" {
			playerArgs = row["args"].([]any)
		}
	}
	joined := fmt.Sprint(playerArgs)
	for _, part := range []string{"--device=jabra", "--volume=32768", "--property=clara.user.id=alice", "--property=node.dont-fallback=true", "--property=node.dont-reconnect=true", "/fixture.wav"} {
		if !strings.Contains(joined, part) {
			t.Fatalf("missing %s: %v", part, playerArgs)
		}
	}
	r.ShutdownPlayback()
	if err := r.ReservePlayback(context.Background(), "alice", "late"); err == nil {
		t.Fatal("shutdown accepted playback")
	}
}

func TestProcessCancellationReapsDescendantsThatRetainPipes(t *testing.T) {
	r := New(context.Background(), Config{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := r.command(ctx, "python3", "-c", `import os,signal,time
if os.fork()==0:
 signal.signal(signal.SIGTERM,signal.SIG_IGN)
 print('ready',flush=True)
 while True:time.sleep(1)
while True:time.sleep(1)
`)
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ready := make([]byte, 6)
	if _, err = io.ReadFull(output, ready); err != nil {
		t.Fatal(err)
	}
	if string(ready) != "ready\n" {
		t.Fatalf("missing process readiness: %q", ready)
	}
	cancel()
	done := make(chan error, 1)
	go func() { _, _ = io.Copy(io.Discard, output); done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled process reported success")
		}
	case <-time.After(4 * time.Second):
		_ = killProcessGroup(cmd.Process.Pid)
		t.Fatal("TERM-ignoring descendant retained its output pipe")
	}
}

func TestSpeechPlaysIncrementallyAndReleasesBlockedGeneration(t *testing.T) {
	r, _, dir := fixtureRuntime(t)
	playerFixture(t, dir)
	pcm := bytes.Repeat([]byte{0, 32}, speechBufferBytes/2+1000)
	sent := make(chan struct{})
	stopped := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		for offset := 0; offset < len(pcm); offset += 12000 {
			fmt.Fprintf(w, "{\"type\":\"audio\",\"pcm\":%q}\n", base64.StdEncoding.EncodeToString(pcm[offset:min(offset+12000, len(pcm))]))
		}
		w.(http.Flusher).Flush()
		close(sent)
		<-q.Context().Done()
		close(stopped)
	}))
	defer server.Close()
	r.config.SpeechURL = server.URL
	r.config.SpeechTimeoutMS = 10000
	if err := r.ReservePlayback(context.Background(), "alice", "speech"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := r.PlaySpeech(context.Background(), "alice", "speech", map[string]any{"input": "fixture"}, []string{"jabra"}, 1)
		done <- err
	}()
	select {
	case <-sent:
	case <-time.After(5 * time.Second):
		t.Fatal("generation never started")
	}
	waitFile(t, filepath.Join(dir, "played.pcm"))
	r.StopPlayback("alice")
	select {
	case err := <-done:
		if err == nil || err.Error() != "Playback stopped" {
			t.Fatalf("stop: %v", err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("blocked generation retained playback")
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("generation request still active")
	}
	if r.PlaybackActive() {
		t.Fatal("reservation leaked")
	}
}

func TestPCMBufferBackpressureAndEarlyClose(t *testing.T) {
	produced := make(chan int, 4)
	b := newPCMBuffer(context.Background(), func(ctx context.Context, emit func([]byte) error) (any, error) {
		for i := 0; i < 3; i++ {
			if err := emit(bytes.Repeat([]byte{byte(i + 1)}, speechBufferBytes)); err != nil {
				return nil, err
			}
			produced <- i
		}
		return "receipt", nil
	})
	defer b.Close()
	for i := 0; i < 2; i++ {
		select {
		case <-produced:
		case <-time.After(time.Second):
			t.Fatal("producer stalled before high water")
		}
	}
	select {
	case <-produced:
		t.Fatal("producer ignored backpressure")
	case <-time.After(20 * time.Millisecond):
	}
	first := make([]byte, speechBufferBytes)
	if _, err := io.ReadFull(b, first); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, bytes.Repeat([]byte{1}, speechBufferBytes)) {
		t.Fatal("PCM changed")
	}
	select {
	case <-produced:
	case <-time.After(time.Second):
		t.Fatal("backpressure never released")
	}
	rest, err := io.ReadAll(b)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(rest, append(bytes.Repeat([]byte{2}, speechBufferBytes), bytes.Repeat([]byte{3}, speechBufferBytes)...)) {
		t.Fatal("queued PCM lost")
	}
	metadata, err := b.Result()
	if err != nil || metadata != "receipt" {
		t.Fatalf("receipt %v %v", metadata, err)
	}
	blocked := newPCMBuffer(context.Background(), func(ctx context.Context, emit func([]byte) error) (any, error) {
		for {
			if err := emit(make([]byte, speechBufferBytes)); err != nil {
				return nil, err
			}
		}
	})
	closed := make(chan struct{})
	go func() { _ = blocked.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("close retained blocked producer")
	}
}

func TestPlaybackRetainsCombinedOutputThroughApplicationCompletion(t *testing.T) {
	r, _, dir := fixtureRuntime(t)
	playerFixture(t, dir)
	ctx := context.Background()
	if err := r.ReservePlayback(ctx, "alice", "clip"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.PlayFile(ctx, "alice", "clip", "/fixture.wav", []string{"jabra", "plantronics"}, 1); err != nil {
		t.Fatal(err)
	}
	if r.PlaybackActive() {
		t.Fatal("completed audio still gated the microphone")
	}
	outputs, err := r.devices(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	background, err := r.acquireOutput(ctx, []string{"jabra", "plantronics"}, outputs)
	if err != nil {
		t.Fatal(err)
	}
	if err = r.ReleasePlayback("alice", "clip"); err != nil {
		t.Fatal(err)
	}
	loads, unloads := 0, 0
	for _, v := range commands(t, dir) {
		args := v.(map[string]any)["args"].([]any)
		if len(args) == 0 {
			continue
		}
		if args[0] == "load-module" {
			loads++
		}
		if args[0] == "unload-module" {
			unloads++
		}
	}
	if loads != 1 || unloads != 0 {
		t.Fatalf("routing churned before background resumed: loads=%d unloads=%d", loads, unloads)
	}
	if err = background.Release(); err != nil {
		t.Fatal(err)
	}
	for _, v := range commands(t, dir) {
		args := v.(map[string]any)["args"].([]any)
		if len(args) > 0 && args[0] == "unload-module" {
			unloads++
		}
	}
	if unloads != 1 {
		t.Fatal("final output lease was not released")
	}
}
