package host

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPlaybackMeterScopesFragmentsAndRecovers(t *testing.T) {
	dir := t.TempDir()
	pactl := `#!/usr/bin/python3
import json,pathlib,sys,time
root=pathlib.Path(__file__).parent
with (root/'commands.jsonl').open('a') as f:f.write(json.dumps({'command':'pactl','args':sys.argv[1:]})+'\n')
if sys.argv[1:]==['subscribe']:
 while True: time.sleep(30)
if (root/'fail').exists():sys.exit(1)
if sys.argv[-1]=='sinks':print('[{"index":1,"name":"speaker","monitor_source_name":"speaker.monitor"}]')
else:print(json.dumps([{'index':i,'sink':1,'properties':{'application.name':app,'clara.user.id':user,'media.name':media}} for i,app,user,media in [(11,'Clara','alice','Clara speech'),(12,'Clara','bob','Clara breathing'),(13,'Other','alice','Clara speech'),(14,'Clara','alice','Other')]]))
`
	parec := `#!/usr/bin/python3
import json,pathlib,sys,time,struct,os
root=pathlib.Path(__file__).parent
with (root/'commands.jsonl').open('a') as f:f.write(json.dumps({'command':'parec','args':sys.argv[1:]})+'\n')
while True:
 data=struct.pack('<ffff',float('nan'),-0.75,float('inf'),0.25)
 os.write(1,data[:3]);os.write(1,data[3:]);time.sleep(.01)
`
	for name, program := range map[string]string{"pactl": pactl, "parec": parec} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
	r := New(context.Background(), Config{})
	r.executable = func(name string) string { return filepath.Join(dir, name) }
	if len(r.outputLevels(false)) != 0 {
		t.Fatal("meter exists without subscribers")
	}
	r.SetOutputUsers([]string{"alice"})
	defer r.SetOutputUsers(nil)
	waitLevel := func(wantAvailable bool, wantPeak bool) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			level := r.outputLevels(false)["alice"]
			if level.Available == wantAvailable && (!wantPeak || math.Abs(level.Peak-.75) < .00001) {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("level never recovered: %#v", r.outputLevels(false))
	}
	waitLevel(true, true)
	for _, v := range commands(t, dir) {
		row := v.(map[string]any)
		if row["command"] != "parec" {
			continue
		}
		args := row["args"].([]any)
		if args[0] != "--monitor-stream=11" {
			t.Fatalf("opened unrelated audio stream: %v", args)
		}
		if !strings.Contains(strings.Join(func() []string {
			a := []string{}
			for _, v := range args {
				a = append(a, v.(string))
			}
			return a
		}(), " "), "--device=speaker.monitor") {
			t.Fatal("wrong monitor source")
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "fail"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	r.meterMu.Lock()
	r.outputMeters.schedule()
	r.meterMu.Unlock()
	waitLevel(false, false)
	if err := os.Remove(filepath.Join(dir, "fail")); err != nil {
		t.Fatal(err)
	}
	r.meterMu.Lock()
	r.outputMeters.schedule()
	r.meterMu.Unlock()
	waitLevel(true, true)
	r.SetOutputUsers(nil)
	if len(r.outputLevels(false)) != 0 {
		t.Fatal("subscriptions leaked")
	}
}
