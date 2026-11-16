package host

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestBreathingSpawnFailureRemainsVisibleToItsUser(t *testing.T) {
	r, _, _ := fixtureRuntime(t)
	err := r.StartBreathing(context.Background(), "alice", nil, "/fixture.wav", 1, 1, []string{"jabra"}, false, false, 0)
	if err == nil {
		t.Fatal("missing player was reported as started")
	}
	status := object(r.BreathingStatus("alice"))
	if status.Get("playing") != false || status.Get("error") != err.Error() {
		t.Fatal("spawn failure was lost", status)
	}
	if object(r.BreathingStatus("bob")).Get("error") != nil {
		t.Fatal("failure crossed user boundary")
	}
}

func TestBreathingUsesExistingDSPWithNativeOwnership(t *testing.T) {
	r, _, dir := fixtureRuntime(t)
	root, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	r.config.AppRoot = root
	// Run the unchanged sample DSP helper. Only its physical pacat endpoint is
	// replaced so this test exercises real pipes without touching any speakers.
	python := `#!/usr/bin/python3
import pathlib,runpy,subprocess,sys
root=pathlib.Path(__file__).parent
original=subprocess.Popen
def popen(command,*args,**kwargs):
 if command[0]=='pacat':command[0]=str(root/'pacat')
 return original(command,*args,**kwargs)
subprocess.Popen=popen
assert sys.argv.pop(1)=='-c'
code=sys.argv.pop(1);sys.argv[0]='-c';exec(compile(code,'<embedded-loop-player>','exec'),{'__name__':'__main__'})
`
	player := `#!/usr/bin/python3
import pathlib,os
root=pathlib.Path(__file__).parent
with (root/'breathing.pcm').open('wb') as output:
 while True:
  data=os.read(0,1920)
  if not data:break
  output.write(data);output.flush()
`
	for name, program := range map[string]string{"python3": python, "pacat": player} {
		if err = os.WriteFile(filepath.Join(dir, name), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
	pcm := bytes.Repeat([]byte{0x10, 0x27}, 48000)
	path := filepath.Join(dir, "loop.wav")
	if err = os.WriteFile(path, append(transcription.PCMHeader(len(pcm), 48000), pcm...), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	preset := j.New("filename", "loop.wav", "description", "fixture")
	if err = r.StartBreathing(ctx, "alice", preset, path, .5, .25, []string{"jabra"}, true, false, 0); err != nil {
		t.Fatal(err)
	}
	defer r.ShutdownBreathing()
	if r.BreathingCanConfigure("bob") || r.BreathingAvailable("bob") == nil {
		t.Fatal("another user can replace background audio")
	}
	if object(r.BreathingStatus("bob")).Get("playing") != false {
		t.Fatal("background state leaked between users")
	}
	waitSamples := func(sample []byte) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			data, err := os.ReadFile(filepath.Join(dir, "breathing.pcm"))
			if err == nil && len(data) >= 1920 && bytes.Equal(data[len(data)-1920:], bytes.Repeat(sample, 960)) {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("background PCM never became %v", sample)
	}
	waitSamples([]byte{0xe2, 0x04}) // 10000 * .5 * .25 = 1250.
	if err = r.BreathingVolume(.6); err != nil {
		t.Fatal(err)
	}
	waitSamples([]byte{0xb8, 0x0b}) // 10000 * .5 * .6 = 3000.
	if err = r.ReservePlayback(ctx, "alice", "speech"); err != nil {
		t.Fatal(err)
	}
	if err = r.PauseBreathing(ctx, true); err != nil {
		t.Fatal(err)
	}
	waitSamples([]byte{0, 0})
	r.ReleasePlayback("alice", "speech")
	if err = r.PauseBreathing(ctx, false); err != nil {
		t.Fatal(err)
	}
	waitSamples([]byte{0xb8, 0x0b})
	if err = r.StopBreathing("bob", 0); err == nil {
		t.Fatal("another user stopped background audio")
	}
	if err = r.StopBreathing("alice", 40); err != nil {
		t.Fatal(err)
	}
	if r.BreathingSelection("alice") != nil || object(r.BreathingStatus("alice")).Get("playing") != false {
		t.Fatal("background reservation leaked")
	}
}
