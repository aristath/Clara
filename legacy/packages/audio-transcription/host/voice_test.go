package host

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func setupVoice(t *testing.T, endpoint string) (*Runtime, string) {
	t.Helper()
	r, _, dir := setupCapture(t)
	data, err := os.ReadFile(r.config.AudioConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]any
	_ = json.Unmarshal(data, &config)
	config["streamingBaseURLs"] = []string{"http://127.0.0.1:1", endpoint}
	data, _ = json.Marshal(config)
	if err = os.WriteFile(r.config.AudioConfigPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	detector := `#!/usr/bin/python3
import json,pathlib,struct,sys
config=json.loads(sys.stdin.buffer.readline())
print(json.dumps({'type':'ready','provider':'cpu','phrase':config['phrase']}),flush=True)
index=0
while True:
 frame=sys.stdin.buffer.read(2560)
 if len(frame)!=2560:break
 print(json.dumps({'type':'frame','index':index,'wake':index==3,'speech':index==3}),flush=True)
 index+=1
`
	capture := `#!/usr/bin/python3
import os,struct,time
pcm=struct.pack('<h',8192)*1280
for i in range(100):
 os.write(1,pcm);time.sleep(.002)
time.sleep(30)
`
	for name, program := range map[string]string{"detector": detector, "parec": capture} {
		if err = os.WriteFile(filepath.Join(dir, name), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
	r.config.WakeRoot = dir
	r.executable = func(name string) string {
		if strings.HasSuffix(name, "/.venv/bin/python") {
			return filepath.Join(dir, "detector")
		}
		return filepath.Join(dir, name)
	}
	t.Cleanup(func() { _ = r.ConfigureVoice(context.Background(), nil, nil); r.releaseHost() })
	return r, dir
}

func TestDisabledVoiceDoesNotClaimAFilteredChatOrClient(t *testing.T) {
	r := New(context.Background(), Config{})
	if !r.VoiceStatus("alice", "", "").Owned {
		t.Fatal("unfiltered disabled status changed")
	}
	if r.VoiceStatus("alice", "chat", "").Owned || r.VoiceStatus("alice", "", "client").Owned {
		t.Fatal("disabled listener claimed a chat/client it does not own")
	}
}
func TestNativeListenerProcessesFramesAndDeliversOnceWithoutSavingAudio(t *testing.T) {
	backend := pairedBackend(t, "Clara, turn on the lights")
	defer backend.Close()
	r, dir := setupVoice(t, backend.URL)
	target := &VoiceTarget{UserID: "alice", SessionID: "chat", ClientID: "client", Mode: "wake", Phrase: "Clara", Threshold: .1, ExpiresAt: time.Now().Add(5 * time.Second).UnixMilli()}
	if err := r.ConfigureVoice(context.Background(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	var deliveries []VoiceDelivery
	waitUntil(t, func() bool { deliveries = r.VoiceDeliveries("alice"); return len(deliveries) > 0 })
	if len(deliveries) != 1 || deliveries[0].Text != "turn on the lights" || deliveries[0].Target.SessionID != "chat" || len(deliveries[0].Transcriptions) != 0 {
		t.Fatalf("voice result changed: %#v", deliveries)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(deliveries[0].UtteranceID) {
		t.Fatal("utterance identity changed format")
	}
	r.AcknowledgeVoice("alice", deliveries[0].UtteranceID)
	if len(r.VoiceDeliveries("alice")) != 0 {
		t.Fatal("completed voice command was replayed")
	}
	if r.VoiceStatus("user-2", "", "").Owned || r.VoiceStatus("alice", "other", "").Owned {
		t.Fatal("voice state crossed its user/chat boundary")
	}
	if !r.InputLevel("alice").Available {
		t.Fatal("native microphone was not visible to its meter")
	}
	if err := r.ConfigureVoice(context.Background(), nil, nil); err != nil {
		t.Fatal(err)
	}
	if r.InputLevel("alice").Available || r.VoiceStatus("alice", "", "").Phase != "disabled" {
		t.Fatal("listener left live capture after stop")
	}
	_ = filepath.WalkDir(filepath.Join(dir, "cache"), func(path string, entry os.DirEntry, err error) error {
		if err == nil && !entry.IsDir() && strings.HasSuffix(path, ".wav") {
			t.Errorf("live listening saved microphone audio: %s", path)
		}
		return err
	})
}

func TestAlwaysOnDoesNotRequireOrStripTheWakePhrase(t *testing.T) {
	backend := pairedBackend(t, "Clara, turn on the lights")
	defer backend.Close()
	r, dir := setupVoice(t, backend.URL)
	path := filepath.Join(dir, "detector")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte(strings.ReplaceAll(string(data), "'wake':index==3", "'wake':False")), 0700); err != nil {
		t.Fatal(err)
	}
	target := &VoiceTarget{UserID: "alice", SessionID: "chat", ClientID: "client", Mode: "always-on", Phrase: "Clara", Threshold: .1, ExpiresAt: time.Now().Add(5 * time.Second).UnixMilli()}
	if err = r.ConfigureVoice(context.Background(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	var deliveries []VoiceDelivery
	waitUntil(t, func() bool { deliveries = r.VoiceDeliveries("alice"); return len(deliveries) > 0 })
	if len(deliveries) != 1 || deliveries[0].Text != "Clara, turn on the lights" {
		t.Fatal("always-on required or stripped a wake phrase", deliveries)
	}
}

func TestVoiceLeaseRenewalKeepsCaptureAndExpiryReapsIt(t *testing.T) {
	backend := pairedBackend(t, "turn on the lights")
	defer backend.Close()
	r, _ := setupVoice(t, backend.URL)
	target := &VoiceTarget{UserID: "alice", SessionID: "chat", ClientID: "client", Mode: "wake", Phrase: "Clara", Threshold: .1, ExpiresAt: time.Now().Add(time.Second).UnixMilli()}
	if err := r.ConfigureVoice(context.Background(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, func() bool { return r.InputLevel("alice").Available })
	r.mu.Lock()
	original := r.voice
	r.mu.Unlock()
	oldExpiry := target.ExpiresAt
	target.ExpiresAt = time.Now().Add(1500 * time.Millisecond).UnixMilli()
	if err := r.ConfigureVoice(context.Background(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	unchanged := r.voice == original
	r.mu.Unlock()
	if !unchanged {
		t.Fatal("lease renewal restarted the capture")
	}
	time.Sleep(time.Until(time.UnixMilli(oldExpiry).Add(30 * time.Millisecond)))
	if !r.InputLevel("alice").Available {
		t.Fatal("renewal did not extend physical capture ownership")
	}
	select {
	case <-original.done:
	case <-time.After(2 * time.Second):
		t.Fatal("expired listener retained physical capture")
	}
	if r.InputLevel("alice").Available || r.VoiceStatus("alice", "chat", "client").Phase != "disabled" {
		t.Fatal("expired capture remained available")
	}
}

func TestAlwaysOnIgnoresPlaybackAudioAndResumesAfterItsCooldown(t *testing.T) {
	backend := pairedBackend(t, "turn on the lights")
	defer backend.Close()
	var requests atomic.Int32
	spy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		requests.Add(1)
		backend.Config.Handler.ServeHTTP(w, q)
	}))
	defer spy.Close()
	r, dir := setupVoice(t, spy.URL)
	detector := `#!/usr/bin/python3
import json,sys
config=json.loads(sys.stdin.buffer.readline())
print(json.dumps({'type':'ready','provider':'cpu','phrase':config['phrase']}),flush=True)
index=0
while True:
 frame=sys.stdin.buffer.read(2560)
 if len(frame)!=2560:break
 print(json.dumps({'type':'frame','index':index,'wake':False,'speech':index in (3,1000)}),flush=True)
 index+=1
`
	capture := `#!/usr/bin/python3
import os,struct,time
pcm=struct.pack('<h',8192)*1280
for i in range(1120):
 os.write(1,pcm);time.sleep(.002)
time.sleep(30)
`
	for name, program := range map[string]string{"detector": detector, "parec": capture} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.ReservePlayback(context.Background(), "alice", "speech"); err != nil {
		t.Fatal(err)
	}
	defer r.ReleasePlayback("alice", "speech")
	target := &VoiceTarget{UserID: "alice", SessionID: "chat", ClientID: "client", Mode: "always-on", Phrase: "Clara", Threshold: .1, ExpiresAt: time.Now().Add(6 * time.Second).UnixMilli()}
	if err := r.ConfigureVoice(context.Background(), target, []string{"missing", "jabra"}); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, func() bool { return r.VoiceStatus("alice", "chat", "client").Phase == "paused" })
	if requests.Load() != 0 {
		t.Fatal("playback audio was submitted to recognition")
	}
	if err := r.ReleasePlayback("alice", "speech"); err != nil {
		t.Fatal(err)
	}
	var deliveries []VoiceDelivery
	waitUntil(t, func() bool { deliveries = r.VoiceDeliveries("alice"); return len(deliveries) > 0 })
	if len(deliveries) != 1 || deliveries[0].Text != "turn on the lights" || requests.Load() != 1 {
		t.Fatal("listening did not resume once", deliveries, requests.Load())
	}
}
