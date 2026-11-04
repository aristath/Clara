package telemetry

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func put(t *testing.T, root, path, text string) {
	t.Helper()
	p := filepath.Join(root, path)
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
}
func canonical(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err = json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}
func equal(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(canonical(t, got), canonical(t, want)) {
		a, _ := json.MarshalIndent(got, "", "  ")
		b, _ := json.MarshalIndent(want, "", "  ")
		t.Fatalf("got %s\nwant %s", a, b)
	}
}
func fixture(t *testing.T) (*Engine, *atomic.Int64) {
	t.Helper()
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	os.Mkdir(bin, 0700)
	put(t, root, "bin/nvidia-smi", "#!/bin/sh\nprintf '%s\\n' '00000000:01:00.0, RTX 3090, 12288, 24576, 88, 47'\n")
	os.Chmod(filepath.Join(bin, "nvidia-smi"), 0700)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	put(t, root, "intel.py", `import json; print(json.dumps([{"id":"0000:0e:00.0","usedBytes":12884901888,"totalBytes":25769803776,"loadPercent":10,"loadSource":"visible-processes"}]))`)
	put(t, root, "snapshot.json", `{"sampledAt":10000,"devices":[{"id":"0000:0e:00.0","usedBytes":12884901888,"totalBytes":25769803776,"loadPercent":10,"loadSource":"device"}]}`)
	put(t, root, "proc/stat", "cpu 200 0 200 1000 999 0 999 0 0 0\ncpu0 200 0 200 1000 999 0 999 0 0 0\n")
	put(t, root, "proc/meminfo", "MemAvailable: 16777216 kB\n")
	for card, vendor := range []string{"0x8086", "0x1002", "0x10de"} {
		id := []string{"0000:0e:00.0", "0000:10:00.0", "0000:01:00.0"}[card]
		put(t, root, "devices/"+id+"/vendor", vendor)
		path := filepath.Join(root, "sys/class/drm", fmt.Sprintf("card%d", card))
		os.MkdirAll(path, 0700)
		if err := os.Symlink(filepath.Join(root, "devices", id), path+"/device"); err != nil {
			t.Fatal(err)
		}
	}
	for name, value := range map[string]string{"mem_info_vram_used": "268435456", "mem_info_vram_total": "536870912", "mem_info_gtt_used": "536870912", "mem_info_gtt_total": "16106127360", "gpu_busy_percent": "35", "hwmon/hwmon4/temp1_input": "62000"} {
		put(t, root, "devices/0000:10:00.0/"+name, value)
	}
	for name, value := range map[string]string{"hwmon0/name": "k10temp", "hwmon0/temp1_input": "70125", "hwmon0/temp3_input": "68000", "hwmon1/name": "spd5118", "hwmon1/temp1_input": "55250", "hwmon2/name": "spd5118", "hwmon2/temp1_input": "51000", "hwmon3/name": "nvme", "hwmon3/temp1_input": "100000"} {
		put(t, root, "sys/class/hwmon/"+name, value)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	e := New(ctx, Config{IntelMetricsPaths: []string{"/snapshot.json"}, IntelHelper: filepath.Join(root, "intel.py")})
	e.root = root
	e.previous = &cpuTimes{800, 1000}
	clock := &atomic.Int64{}
	clock.Store(10000)
	e.now = func() time.Time { return time.UnixMilli(clock.Load()) }
	e.sysinfo = func(info *syscall.Sysinfo_t) error {
		info.Totalram = 32 * 1024 * 1024 * 1024
		info.Freeram = 1
		info.Unit = 1
		return nil
	}
	return e, clock
}
func TestPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var captured struct {
		Samples []struct {
			Scenario string
			Value    map[string]any
		}
		Nvidia []struct {
			CSV   string
			Value any
		}
		Intel []struct {
			Input json.RawMessage
			Value any
			Error string
		}
	}
	if err = json.Unmarshal(data, &captured); err != nil {
		t.Fatal(err)
	}
	for _, row := range captured.Samples {
		t.Run(row.Scenario, func(t *testing.T) {
			e, _ := fixture(t)
			switch row.Scenario {
			case "stale-intel":
				put(t, e.root, "snapshot.json", `{"sampledAt":0,"devices":[]}`)
			case "missing-sensors":
				os.RemoveAll(filepath.Join(e.root, "sys/class/hwmon"))
				os.RemoveAll(filepath.Join(e.root, "devices/0000:10:00.0/hwmon"))
			case "failed-nvidia":
				put(t, e.root, "bin/nvidia-smi", "#!/bin/sh\nexit 1\n")
			}
			got, err := e.Metrics(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			delete(row.Value, "subconsciousActive")
			equal(t, got, row.Value)
		})
	}
	for _, row := range captured.Nvidia {
		equal(t, parseNvidia(row.CSV), row.Value)
	}
	for _, row := range captured.Intel {
		value, err := j.Decode(row.Input)
		if err != nil {
			t.Fatal(err)
		}
		got, err := parseIntel(value, 10000)
		if row.Error != "" {
			if err == nil || err.Error() != row.Error {
				t.Fatalf("Intel error=%v want=%s", err, row.Error)
			}
		} else {
			if err != nil {
				t.Fatal(err)
			}
			equal(t, got, row.Value)
		}
	}
}
func TestCoalescingAndCPU(t *testing.T) {
	e, clock := fixture(t)
	ctx := context.Background()
	var wg sync.WaitGroup
	values := make([]*Metrics, 20)
	for i := range values {
		wg.Add(1)
		go func() { defer wg.Done(); values[i], _ = e.Metrics(ctx) }()
	}
	wg.Wait()
	for _, v := range values {
		if v != values[0] {
			t.Fatal("concurrent samples were not shared")
		}
	}
	if again, _ := e.Metrics(ctx); again != values[0] {
		t.Fatal("cached sample replaced")
	}
	clock.Store(11500)
	put(t, e.root, "proc/stat", "cpu0 300 0 300 1200 999999 0 999999 0\n")
	next, err := e.Metrics(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if next == values[0] || next.CPU == nil || *next.CPU != 50 {
		t.Fatalf("CPU sample=%+v", next)
	}
	put(t, e.root, "proc/stat", "bad")
	clock.Store(13000)
	next, _ = e.Metrics(ctx)
	if next.CPU != nil {
		t.Fatal("invalid CPU became a percentage")
	}
	put(t, e.root, "proc/stat", "cpu0 400 0 400 1400 0 0 0\n")
	clock.Store(14500)
	next, _ = e.Metrics(ctx)
	if next.CPU == nil || *next.CPU != 50 {
		t.Fatal("CPU did not recover against last valid baseline")
	}
}
func TestPartialFailureAndRecovery(t *testing.T) {
	e, clock := fixture(t)
	// A real FIFO keeps the driver's read pending across several polls.
	path := filepath.Join(e.root, "devices/0000:10:00.0/gpu_busy_percent")
	os.Remove(path)
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		value, err := e.Metrics(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if value.GPUs[2]["loadPercent"] != (*float64)(nil) || value.GPUs[0]["loadPercent"] == nil || value.RAM.Load == nil {
			t.Fatal("failed source discarded healthy readings")
		}
		clock.Add(2000)
	}
	e.mu.Lock()
	pending := len(e.sources)
	e.mu.Unlock()
	if pending != 1 {
		t.Fatalf("stuck reads accumulated: %d", pending)
	}
	done := make(chan struct{})
	go func() { defer close(done); os.WriteFile(path, []byte("35"), 0600) }()
	<-done
	// Let the original read complete, then restore the source as a regular file.
	for i := 0; i < 100; i++ {
		e.mu.Lock()
		n := len(e.sources)
		e.mu.Unlock()
		if n == 0 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	os.Remove(path)
	put(t, e.root, "devices/0000:10:00.0/gpu_busy_percent", "35")
	clock.Add(2000)
	value, err := e.Metrics(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	load := value.GPUs[2]["loadPercent"].(*float64)
	if load == nil || *load != 35 {
		t.Fatal("counter did not recover")
	}
}
func TestProbeTimeoutAndMemoryFallback(t *testing.T) {
	e, _ := fixture(t)
	put(t, e.root, "bin/nvidia-smi", "#!/bin/sh\nsleep 10\n")
	put(t, e.root, "proc/meminfo", "not meminfo")
	e.sysinfo = func(i *syscall.Sysinfo_t) error { i.Totalram = 1000; i.Freeram = 250; i.Unit = 1; return nil }
	start := time.Now()
	value, err := e.Metrics(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 4*time.Second || len(value.GPUs) != 3 || value.GPUs[0]["name"] != "NVIDIA GPU" || value.RAM.Load == nil || *value.RAM.Load != 75 {
		t.Fatalf("stalled probe affected healthy data: %+v", value)
	}
}
func TestNormalizationAndMissingCounters(t *testing.T) {
	if utilization(nil, number(float64(1))) != nil || utilization(number(float64(1)), number(float64(0))) != nil {
		t.Fatal("invented percentage")
	}
	value, _ := j.Decode([]byte(`{"sampledAt":"10000","devices":[{"id":"0000:0e:00.0","usedBytes":"3","totalBytes":"6","loadPercent":"0","loadSource":"device"}]}`))
	devices, err := parseIntel(value, 10000)
	if err != nil || len(devices) != 1 || *number(devices[0].Get("loadPercent")) != 0 {
		t.Fatal("equivalent numeric values rejected")
	}
	for _, temp := range []string{"", "[N/A]", "NaN", "-2", "151"} {
		if parseNvidia("00000000:01:00.0, GPU, 100, 200, 50, " + temp)[0]["temperatureCelsius"] != (*float64)(nil) {
			t.Fatal("invalid temperature became zero")
		}
	}
}

func TestMeminfoPriorityAndFieldRecovery(t *testing.T) {
	e, clock := fixture(t)
	put(t, e.root, "proc/meminfo", "MemTotal: 1024 kB\nMemAvailable: 256 kB\n")
	e.sysinfo = func(*syscall.Sysinfo_t) error { return fmt.Errorf("unavailable") }
	value, err := e.Metrics(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if value.RAM.Load == nil || *value.RAM.Load != 75 || *value.RAM.Total != 1024*1024 {
		t.Fatal("meminfo was replaced by syscall fallback")
	}
	clock.Add(2000)
	put(t, e.root, "proc/meminfo", "MemTotal: 1024 kB\n")
	value, _ = e.Metrics(context.Background())
	if value.RAM.Total == nil || value.RAM.Used != nil || value.RAM.Load != nil {
		t.Fatal("failed available memory counter discarded total or invented usage")
	}
}

func TestCallerCancellationDoesNotCancelSharedSample(t *testing.T) {
	e, _ := fixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := e.Metrics(ctx); err != context.Canceled {
		t.Fatalf("cancelled caller: %v", err)
	}
	value, err := e.Metrics(context.Background())
	if err != nil || len(value.GPUs) != 3 {
		t.Fatal("caller cancellation stopped shared collection")
	}
}

func TestLateSourceIsDiscardedAndNextPollReadsAgain(t *testing.T) {
	e, _ := fixture(t)
	release := make(chan struct{})
	var calls atomic.Int64
	read := func() (string, error) { calls.Add(1); <-release; return "late", nil }
	if _, err := source(e, "blocked", time.Millisecond, read); err != context.DeadlineExceeded {
		t.Fatal(err)
	}
	if _, err := source(e, "blocked", time.Millisecond, read); err != context.DeadlineExceeded {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatal("timed-out source was started again while still blocked")
	}
	close(release)
	for i := 0; i < 100; i++ {
		e.mu.Lock()
		_, pending := e.sources["blocked"]
		e.mu.Unlock()
		if !pending {
			break
		}
		time.Sleep(time.Millisecond)
	}
	value, err := source(e, "blocked", time.Second, func() (string, error) { calls.Add(1); return "fresh", nil })
	if err != nil || value != "fresh" || calls.Load() != 2 {
		t.Fatal("late result replaced a fresh reading")
	}
}

func TestOverflowingCounterDoesNotBreakHealthyResponse(t *testing.T) {
	value := parseNvidia("00000000:01:00.0, GPU, 1e308, 1e308, 50, 47")[0]
	if _, err := json.Marshal(value); err != nil {
		t.Fatal("invalid memory counter broke response", err)
	}
	mem := value["memory"].(Memory)
	if mem.Used != nil || mem.Total != nil || mem.Load != nil || *value["loadPercent"].(*float64) != 50 {
		t.Fatal("overflow affected healthy readings")
	}
}
