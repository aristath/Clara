package host

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func fixtureRuntime(t *testing.T) (*Runtime, map[string]any, string) {
	t.Helper()
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture map[string]any
	if err = json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err = os.WriteFile(filepath.Join(dir, "fixture.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	program := `#!/usr/bin/python3
import json,pathlib,sys,time
root=pathlib.Path(__file__).parent
with (root/'commands.jsonl').open('a') as f: f.write(json.dumps({'command':'pactl','args':sys.argv[1:]})+'\n')
if (root/'fail').exists():
 print('Controlled audio service unavailable',file=sys.stderr);sys.exit(1)
if (root/'hang').exists(): time.sleep(30)
data=json.loads((root/'fixture.json').read_text());args=sys.argv[1:]
if args[0]=='get-default-source' or args[0]=='get-default-sink': print('jabra')
elif args[-1]=='sources': print(json.dumps(data['sources']))
elif args[-1]=='sinks': print(json.dumps(data['sinks']))
elif args[-1]=='sink-inputs': print(json.dumps([{'index':9,'properties':{'application.process.id':(root/'player.pid').read_text()}},{'index':10,'properties':{'application.process.id':'unrelated'}}]))
elif args[-1]=='modules': print((root/'modules.json').read_text() if (root/'modules.json').exists() else '[]')
elif args[0]=='unload-module':
 if (root/'modules.json').exists():
  modules=json.loads((root/'modules.json').read_text());(root/'modules.json').write_text(json.dumps([m for m in modules if str(m['index'])!=args[1]]))
elif args[0]=='load-module':
 if (root/'fail-load').exists(): sys.exit(1)
 print('42')
`
	if err = os.WriteFile(filepath.Join(dir, "pactl"), []byte(program), 0700); err != nil {
		t.Fatal(err)
	}
	r := New(context.Background(), Config{})
	r.executable = func(name string) string { return filepath.Join(dir, name) }
	return r, fixture, dir
}

func jsonValue(t *testing.T, v any) any {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err = json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}
func commands(t *testing.T, dir string) []any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "commands.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var rows []any
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var row any
		if err = json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, row)
	}
	return rows
}

func TestTypeScriptDeviceAndRoutingPredecessor(t *testing.T) {
	r, fixture, dir := fixtureRuntime(t)
	ctx := context.Background()
	inputs, err := r.Inputs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got := jsonValue(t, map[string]any{"inputs": inputs}); !reflect.DeepEqual(got, fixture["inputs"]) {
		t.Fatalf("inputs: %#v != %#v", got, fixture["inputs"])
	}
	outputs, err := r.Outputs(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := jsonValue(t, outputs); !reflect.DeepEqual(got, fixture["outputs"]) {
		t.Fatalf("outputs: %#v != %#v", got, fixture["outputs"])
	}
	devices, err := r.devices(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	// The extra enumeration above is test setup, outside the captured operation trace.
	if err = os.WriteFile(filepath.Join(dir, "commands.jsonl"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, value := range fixture["routes"].([]any) {
		row := value.(map[string]any)
		selection := []string{}
		for _, id := range row["selection"].([]any) {
			selection = append(selection, id.(string))
		}
		lease, err := r.acquireOutput(ctx, selection, devices)
		if expected, ok := row["error"]; ok {
			if err == nil || err.Error() != expected {
				t.Fatalf("route failure: %v != %v", err, expected)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if lease.ID != row["id"] {
			t.Fatalf("route: %#v != %#v", lease, row)
		}
		if err = lease.Release(); err != nil {
			t.Fatal(err)
		}
		if err = lease.Release(); err != nil {
			t.Fatal(err)
		}
	}
	got := commands(t, dir)
	expected := fixture["commands"].([]any)[4 : 4+len(got)]
	if !reflect.DeepEqual(got, expected) {
		t.Fatalf("actual process commands differ from TS: %#v != %#v", got, expected)
	}
}

func TestSharedOutputLease(t *testing.T) {
	r, _, dir := fixtureRuntime(t)
	ctx := context.Background()
	outputs := []Device{{ID: "jabra", Available: true}, {ID: "plantronics", Available: true}}
	leases := make([]*Lease, 2)
	failures := make(chan error, 2)
	var jobs sync.WaitGroup
	for i := range leases {
		jobs.Go(func() {
			var err error
			leases[i], err = r.acquireOutput(ctx, []string{"jabra", "plantronics"}, outputs)
			failures <- err
		})
	}
	jobs.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(commands(t, dir)) != 1 {
		t.Fatal("concurrent consumers loaded duplicate output modules")
	}
	if leases[0].ID != leases[1].ID {
		t.Fatal("consumers did not share selected output")
	}
	if err := leases[0].Release(); err != nil {
		t.Fatal(err)
	}
	if len(commands(t, dir)) != 1 {
		t.Fatal("output unloaded while another consumer still owns it")
	}
	if err := leases[1].Release(); err != nil {
		t.Fatal(err)
	}
	if err := leases[1].Release(); err != nil {
		t.Fatal(err)
	}
	if len(commands(t, dir)) != 2 {
		t.Fatal("output was not unloaded exactly once")
	}
}

func TestRoutingRecoversAbandonedAndUnacknowledgedModules(t *testing.T) {
	r, _, dir := fixtureRuntime(t)
	ctx := context.Background()
	modules := []map[string]any{
		{"index": 40, "name": "module-combine-sink", "argument": "sink_name=clara_outputs_0123456789abcdef sinks=a,b"},
		{"index": 41, "name": "module-combine-sink", "argument": "sink_name=someone_else sinks=a,b"},
		{"index": 42, "name": "module-other", "argument": "sink_name=clara_outputs_0123456789abcdef"},
	}
	data, _ := json.Marshal(modules)
	path := filepath.Join(dir, "modules.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := r.clearAbandonedRoutes(ctx); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(path)
	var left []map[string]any
	if err := json.Unmarshal(data, &left); err != nil || len(left) != 2 || left[0]["index"] != float64(41) {
		t.Fatal("cleanup touched foreign modules", string(data), err)
	}
	outputs := []Device{{ID: "a", Available: true}, {ID: "b", Available: true}}
	lease, err := r.acquireOutput(ctx, []string{"a", "b"}, outputs)
	if err != nil {
		t.Fatal(err)
	}
	id := lease.ID
	if err = lease.Release(); err != nil {
		t.Fatal(err)
	}
	data, _ = json.Marshal([]map[string]any{{"index": 43, "name": "module-combine-sink", "argument": "sink_name=" + id + " sinks=a,b"}})
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "fail-load"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	lease, err = r.acquireOutput(ctx, []string{"a", "b"}, outputs)
	if err != nil || lease.ID != id {
		t.Fatal("unacknowledged live sink was not adopted", lease, err)
	}
	if err = lease.Release(); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(path)
	if strings.TrimSpace(string(data)) != "[]" {
		t.Fatal("adopted module leaked", string(data))
	}
}

func TestDeviceFailureRecoveryAndEquivalentValues(t *testing.T) {
	r, fixture, dir := fixtureRuntime(t)
	if err := os.WriteFile(filepath.Join(dir, "fail"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Inputs(context.Background()); err == nil {
		t.Fatal("failed source was reported as an empty authoritative inventory")
	}
	if err := os.Remove(filepath.Join(dir, "fail")); err != nil {
		t.Fatal(err)
	}
	sources := fixture["sources"].([]any)
	sources[0].(map[string]any)["monitor_of_sink"] = "4294967295"
	sources[1].(map[string]any)["mute"] = "yes"
	fixture["sources"] = append(sources, nil, map[string]any{"description": "damaged row"})
	data, err := json.Marshal(fixture)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "fixture.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	devices, err := r.Inputs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 3 || devices[0].ID != "jabra" || devices[1].Muted == nil || !*devices[1].Muted {
		t.Fatalf("healthy devices/equivalent fields lost: %#v", devices)
	}
	if err = os.WriteFile(filepath.Join(dir, "hang"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started := time.Now()
	if _, err = r.Inputs(ctx); err == nil {
		t.Fatal("cancellation was ignored")
	}
	if time.Since(started) > 3*time.Second {
		t.Fatal("canceled control probe did not terminate")
	}
	if err = os.Remove(filepath.Join(dir, "hang")); err != nil {
		t.Fatal(err)
	}
	if _, err = r.Inputs(context.Background()); err != nil {
		t.Fatal("device discovery did not recover", err)
	}
}
