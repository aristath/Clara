package host

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func setupCapture(t *testing.T) (*Runtime, map[string]any, string) {
	t.Helper()
	r, fixture, dir := fixtureRuntime(t)
	config := map[string]any{"baseURL": "http://127.0.0.1:1", "model": "fixture/model", "cacheDir": filepath.Join(dir, "cache"), "ffmpeg": "/usr/bin/ffmpeg", "ffprobe": "/usr/bin/ffprobe", "limits": map[string]any{"maxAudioBytes": 1073741824, "maxResponseBytes": 67108864, "maxRequestBytes": 4194304, "maxDiagnosticBytes": 1048576, "metadataTimeoutSeconds": 120, "probeTimeoutSeconds": 600, "maxPendingAudioBytes": 67108864}}
	data, _ := json.Marshal(config)
	path := filepath.Join(dir, "audio.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	r.config.AudioConfigPath = path
	program := `#!/usr/bin/python3
import json,pathlib,struct,sys,time
root=pathlib.Path(__file__).parent
(root/'capture-started').write_text(str(__import__('os').getpid()))
(root/'capture-args.json').write_text(json.dumps({'command':'parec','args':sys.argv[1:]}))
if (root/'wait').exists():
 sys.stdout.buffer.write(struct.pack('<h',-16384));sys.stdout.buffer.flush();time.sleep(30)
else:
 pcm=b''.join(struct.pack('<h',-32768 if n%4==0 else 16384 if n%4==1 else 0) for n in range(16000))
 sys.stdout.buffer.write(pcm[:1]);sys.stdout.buffer.flush()
 sys.stdout.buffer.write(pcm[1:]+bytes(20));sys.stdout.buffer.flush();time.sleep(30)
`
	if err := os.WriteFile(filepath.Join(dir, "parec"), []byte(program), 0700); err != nil {
		t.Fatal(err)
	}
	return r, fixture, dir
}

func waitUntil(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("fixture operation did not become ready")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestCompletedCaptureRecoversAfterNativeStateLossWithoutRecordingAgain(t *testing.T) {
	for _, partial := range []bool{false, true} {
		t.Run(fmt.Sprint("partial=", partial), func(t *testing.T) {
			r, _, _ := setupCapture(t)
			captured, err := r.Capture(context.Background(), "user-1", "retained", "jabra", 1, false, nil)
			if err != nil {
				t.Fatal(err)
			}
			r.closeCaptures()
			if partial {
				if err = os.Rename(captured.Path, captured.Path+".partial"); err != nil {
					t.Fatal(err)
				}
			}
			fresh := New(context.Background(), r.config)
			fresh.executable = func(string) string {
				return filepath.Join(filepath.Dir(r.config.AudioConfigPath), "must-not-run-any-process")
			}
			defer fresh.releaseHost()
			recovered, err := fresh.RecoverCapture(context.Background(), "user-1", "retained", "jabra", 1)
			if err != nil || recovered.Peak != captured.Peak || recovered.DurationMS != captured.DurationMS {
				t.Fatalf("retained capture was lost: %#v %v", recovered, err)
			}
			// No executable exists for this fresh owner: successful recovery therefore
			// cannot have opened another microphone or rerun the original capture.
			if err = fresh.ConfirmCapture("user-1", "retained"); err != nil {
				t.Fatal(err)
			}
			if err = fresh.DiscardCapture("user-1", "retained"); err != nil {
				t.Fatal(err)
			}
			if _, err = os.Stat(recovered.Path); !os.IsNotExist(err) {
				t.Fatal("confirmed recording scratch file remained", err)
			}
		})
	}
}

func TestRealCaptureMatchesTypeScriptWaveAndSelection(t *testing.T) {
	r, fixture, dir := setupCapture(t)
	record, err := r.Capture(context.Background(), "user-1", "first", "jabra", 1, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !r.RecordingActive() {
		t.Fatal("capture reservation was released before asset publication")
	}
	data, err := os.ReadFile(record.Path)
	if err != nil {
		t.Fatal(err)
	}
	expected := fixture["recording"].(map[string]any)
	digest := sha256.Sum256(data)
	if hex.EncodeToString(digest[:]) != expected["wavSHA256"] || len(data) != int(expected["wavBytes"].(float64)) {
		t.Fatal("WAV bytes differ from actual TypeScript output")
	}
	if record.Device != expected["device"] || record.Microphone != expected["microphone"] || record.DurationMS != expected["durationMs"] || record.Peak != expected["peak"] {
		t.Fatalf("capture metadata differs: %#v", record)
	}
	var command any
	data, err = os.ReadFile(filepath.Join(dir, "capture-args.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &command); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(command, fixture["captureArgs"]) {
		t.Fatalf("actual capture command differs: %#v != %#v", command, fixture["captureArgs"])
	}
	if err = r.DiscardCapture("other", "first"); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(record.Path); err != nil {
		t.Fatal("another user removed the recording")
	}
	if err = r.ConfirmCapture("user-1", "first"); err != nil {
		t.Fatal(err)
	}
	if r.RecordingActive() {
		t.Fatal("confirmed capture retained its microphone reservation")
	}
	if err = r.DiscardCapture("user-1", "first"); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(record.Path); !os.IsNotExist(err) {
		t.Fatal("confirmed publication did not release temporary capture")
	}
}

func TestCaptureCancellationIsScopedAndReleasesMicrophone(t *testing.T) {
	r, _, dir := setupCapture(t)
	if err := os.WriteFile(filepath.Join(dir, "wait"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := r.Capture(context.Background(), "user-1", "cancel", "jabra", 5, false, nil)
		done <- err
	}()
	waitUntil(t, func() bool { _, err := os.Stat(filepath.Join(dir, "capture-started")); return err == nil })
	waitUntil(t, func() bool { return r.InputLevel("user-1").Peak == 0.5 })
	if level := r.InputLevel("other"); level.Available || level.Peak != 0 {
		t.Fatal("microphone level crossed user scope")
	}
	r.StopRecording("other")
	if !r.RecordingActive() {
		t.Fatal("another user canceled recording")
	}
	r.StopRecording("user-1")
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "cancelled") {
			t.Fatal("recording cancellation was not reported", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("recording did not stop")
	}
	if r.RecordingActive() {
		t.Fatal("canceled recording retained its reservation")
	}
	if level := r.InputLevel("user-1"); level.Available || level.Peak != 0 {
		t.Fatal("canceled recording retained an input meter")
	}
	files, _ := filepath.Glob(filepath.Join(dir, "cache/captures/*"))
	if len(files) != 0 {
		t.Fatal("incomplete audio was retained as completed", files)
	}
	if err := os.Remove(filepath.Join(dir, "wait")); err != nil {
		t.Fatal(err)
	}
	result, err := r.Capture(context.Background(), "user-1", "after-cancel", "jabra", 1, false, nil)
	if err != nil {
		t.Fatal("capture did not recover", err)
	}
	if err = r.DiscardCapture("user-1", result.ID); err != nil {
		t.Fatal(err)
	}
}

func TestCaptureDoesNotSwitchToAnotherMicrophone(t *testing.T) {
	r, _, dir := setupCapture(t)
	for _, id := range []string{"unknown", "missing", "plantronics"} {
		if _, err := r.Capture(context.Background(), "user-1", id, id, 1, false, nil); err == nil {
			t.Fatal("unavailable/muted selection was accepted", id)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "capture-started")); !os.IsNotExist(err) {
		t.Fatal("capture started despite unavailable selection")
	}
}

func TestInputMeterKeepsFragmentedSamplesAndUserScope(t *testing.T) {
	r := New(context.Background(), Config{})
	r.SetInputUsers([]string{"user-1"})
	a, b := r.openInputMeter("user-1"), r.openInputMeter("other")
	defer a.Close()
	defer b.Close()
	a.Write([]byte{0})
	a.Write([]byte{128})
	b.Write([]byte{0, 64})
	if got := r.InputLevel("user-1"); got.Peak != 1 || !got.Available {
		t.Fatal(got)
	}
	if got := r.InputLevel("other"); got.Peak != 0.5 || !got.Available {
		t.Fatal(got)
	}
	if got := r.inputLevels(true); len(got) != 1 || got["user-1"].Peak != 1 {
		t.Fatal(got)
	}
	if got := r.InputLevel("user-1"); got.Peak != 0 || !got.Available {
		t.Fatal("published peak was not cleared", got)
	}
	a.Close()
	if got := r.InputLevel("user-1"); got.Peak != 0 || got.Available {
		t.Fatal("closed capture stayed available", got)
	}
}
