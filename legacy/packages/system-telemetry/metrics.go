// Package telemetry reads host measurements without making a failed source an application failure.
package telemetry

import (
	"context"
	"errors"
	"math"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type Config struct {
	IntelMetricsPaths []string `json:"intelMetricsPaths"`
	IntelHelper       string   `json:"intelHelper"`
}
type Memory struct {
	Used  *float64 `json:"usedBytes"`
	Total *float64 `json:"totalBytes"`
	Load  *float64 `json:"loadPercent"`
}
type Metrics struct {
	SampledAt      int64            `json:"sampledAt"`
	CPU            *float64         `json:"cpuLoadPercent"`
	CPUTemperature *float64         `json:"cpuTemperatureCelsius"`
	RAMTemperature *float64         `json:"ramTemperatureCelsius"`
	RAM            Memory           `json:"ram"`
	GPUs           []map[string]any `json:"gpus"`
}
type cpuTimes struct{ idle, total float64 }
type attempt struct {
	expired atomic.Bool
	done    chan struct{}
	value   any
	err     error
}
type Engine struct {
	ctx      context.Context
	config   Config
	root     string // A filesystem fixture root in native tests; empty on the host.
	mu       sync.Mutex
	sources  map[string]*attempt
	pending  chan struct{}
	cached   *Metrics
	previous *cpuTimes
	now      func() time.Time
	sysinfo  func(*syscall.Sysinfo_t) error
}

func New(ctx context.Context, config Config) *Engine {
	e := &Engine{ctx: ctx, config: config, sources: map[string]*attempt{}, now: time.Now, sysinfo: syscall.Sysinfo}
	e.previous = e.cpu()
	return e
}

// One outstanding read per source prevents a stuck kernel read accumulating on every poll.
func source[T any](e *Engine, key string, timeout time.Duration, read func() (T, error)) (T, error) {
	e.mu.Lock()
	a := e.sources[key]
	if a == nil {
		a = &attempt{done: make(chan struct{})}
		e.sources[key] = a
		go func() {
			a.value, a.err = read()
			e.mu.Lock()
			delete(e.sources, key)
			close(a.done)
			e.mu.Unlock()
		}()
	}
	e.mu.Unlock()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	var zero T
	if a.expired.Load() {
		return zero, context.DeadlineExceeded
	}
	select {
	case <-a.done:
		if a.expired.Load() {
			return zero, context.DeadlineExceeded
		}
		if a.err != nil {
			return zero, a.err
		}
		return a.value.(T), nil
	case <-timer.C:
		a.expired.Store(true)
		return zero, context.DeadlineExceeded
	case <-e.ctx.Done():
		return zero, e.ctx.Err()
	}
}
func within[T any](ctx context.Context, timeout time.Duration, read func() (T, error)) (T, error) {
	done := make(chan struct {
		value T
		err   error
	}, 1)
	go func() {
		v, err := read()
		done <- struct {
			value T
			err   error
		}{v, err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	var zero T
	select {
	case out := <-done:
		return out.value, out.err
	case <-timer.C:
		return zero, context.DeadlineExceeded
	case <-ctx.Done():
		return zero, ctx.Err()
	}
}
func (e *Engine) path(path string) string {
	if e.root != "" {
		return filepath.Join(e.root, path)
	}
	return path
}
func (e *Engine) text(path string) (string, error) { return e.readText(path, 750*time.Millisecond) }
func (e *Engine) readText(path string, timeout time.Duration) (string, error) {
	return source(e, "read:"+path, timeout, func() (string, error) {
		b, err := storage.ReadFile(e.path(path))
		return strings.TrimSpace(string(b)), err
	})
}
func (e *Engine) names(path string, timeout time.Duration) []string {
	names, _ := source(e, "dir:"+path, timeout, func() ([]string, error) {
		entries, err := storage.ReadDir(e.path(path))
		if err != nil {
			return nil, err
		}
		out := []string{}
		for _, entry := range entries {
			out = append(out, entry.Name())
		}
		return out, nil
	})
	return names
}
func number(v any) *float64 {
	if p, ok := v.(*float64); ok {
		if p == nil || math.IsNaN(*p) || math.IsInf(*p, 0) {
			return nil
		}
		return p
	}
	n, ok := j.Number(v).(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		return nil
	}
	return &n
}
func scalar(n *float64) any {
	if n == nil {
		return nil
	}
	return *n
}
func bounded(n *float64, max float64) *float64 {
	if n == nil || *n < 0 || *n > max {
		return nil
	}
	return n
}
func utilization(used, total *float64) *float64 {
	used, total = number(used), number(total)
	if used == nil || total == nil || *used < 0 || *total <= 0 {
		return nil
	}
	n := math.Max(0, math.Min(100, *used / *total * 100))
	return &n
}
func memory(used, total *float64) Memory {
	used, total = number(used), number(total)
	return Memory{used, total, utilization(used, total)}
}
func (e *Engine) counter(path string) *float64 {
	s, err := e.text(path)
	if err != nil || s == "" {
		return nil
	}
	return number(s)
}
func (e *Engine) temperature(path string) *float64 {
	n := e.counter(path)
	if n != nil {
		*n /= 1000
	}
	return bounded(n, 150)
}
func hottest(values []*float64) *float64 {
	var hot *float64
	for _, n := range values {
		if n != nil && (hot == nil || *n > *hot) {
			hot = n
		}
	}
	return hot
}
func parallel[T any](items []string, read func(string) T) []T {
	values := make([]T, len(items))
	var wg sync.WaitGroup
	for i, item := range items {
		wg.Add(1)
		go func() { defer wg.Done(); values[i] = read(item) }()
	}
	wg.Wait()
	return values
}

var sensorRE = regexp.MustCompile(`^temp\d+_input$`)
var cardRE = regexp.MustCompile(`^card\d+$`)
var pciRE = regexp.MustCompile(`^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$`)

func (e *Engine) temperatures() (cpu, ram *float64) {
	type reading struct {
		kind  string
		value *float64
	}
	readings := parallel(e.names("/sys/class/hwmon", 750*time.Millisecond), func(name string) reading {
		path := "/sys/class/hwmon/" + name
		driver, _ := e.text(path + "/name")
		kind := ""
		switch driver {
		case "k10temp", "coretemp", "zenpower", "cpu_thermal":
			kind = "cpu"
		case "spd5118", "jc42":
			kind = "ram"
		default:
			return reading{}
		}
		values := parallel(e.names(path, 750*time.Millisecond), func(sensor string) *float64 {
			if !sensorRE.MatchString(sensor) {
				return nil
			}
			return e.temperature(path + "/" + sensor)
		})
		return reading{kind, hottest(values)}
	})
	for _, r := range readings {
		if r.kind == "cpu" {
			cpu = hottest([]*float64{cpu, r.value})
		}
		if r.kind == "ram" {
			ram = hottest([]*float64{ram, r.value})
		}
	}
	return
}
func (e *Engine) gpuTemperature(path string) *float64 {
	return hottest(parallel(e.names(path+"/hwmon", 750*time.Millisecond), func(name string) *float64 { return e.temperature(path + "/hwmon/" + name + "/temp1_input") }))
}
func (e *Engine) cpu() *cpuTimes {
	s, err := e.text("/proc/stat")
	if err != nil {
		return nil
	}
	out := &cpuTimes{}
	count := 0
	// Match Node/libuv's per-CPU user, nice, system, idle and IRQ fields.
	for line := range strings.SplitSeq(s, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 7 || !strings.HasPrefix(fields[0], "cpu") || fields[0] == "cpu" {
			continue
		}
		if _, err := strconv.Atoi(strings.TrimPrefix(fields[0], "cpu")); err != nil {
			continue
		}
		for _, i := range []int{1, 2, 3, 4, 6} {
			n, err := strconv.ParseFloat(fields[i], 64)
			if err != nil || n < 0 || math.IsNaN(n) || math.IsInf(n, 0) {
				return nil
			}
			out.total += n
			if i == 4 {
				out.idle += n
			}
		}
		count++
	}
	if count == 0 || math.IsInf(out.total, 0) || math.IsNaN(out.total) {
		return nil
	}
	return out
}
func (e *Engine) ram() Memory {
	var total, available *float64
	if text, err := e.text("/proc/meminfo"); err == nil {
		for line := range strings.SplitSeq(text, "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			n := counter(fields[1])
			if n == nil {
				continue
			}
			value := *n * 1024
			switch fields[0] {
			case "MemTotal:":
				if value > 0 {
					total = &value
				}
			case "MemAvailable:":
				available = &value
			}
		}
	}
	if total == nil || available == nil {
		var info syscall.Sysinfo_t
		if e.sysinfo(&info) == nil {
			if total == nil {
				n := float64(info.Totalram) * float64(info.Unit)
				total = &n
			}
			if available == nil {
				n := float64(info.Freeram) * float64(info.Unit)
				available = &n
			}
		}
	}
	var used *float64
	if total != nil && available != nil {
		n := *total - *available
		used = &n
	}
	return memory(used, total)
}

func parseNvidia(csv string) []map[string]any {
	out := []map[string]any{}
	for line := range strings.SplitSeq(csv, "\n") {
		fields := strings.Split(line, ",")
		if len(fields) < 2 {
			continue
		}
		for i := range fields {
			fields[i] = strings.TrimSpace(fields[i])
		}
		if fields[0] == "" || fields[1] == "" {
			continue
		}
		get := func(i int) *float64 {
			if i >= len(fields) || fields[i] == "" {
				return nil
			}
			return number(fields[i])
		}
		used, total := get(2), get(3)
		if used != nil {
			*used *= 1024 * 1024
		}
		if total != nil {
			*total *= 1024 * 1024
		}
		load := bounded(get(4), 100)
		var src any
		if load != nil {
			src = "device"
		}
		out = append(out, map[string]any{"id": strings.Replace(strings.ToLower(fields[0]), "00000000:", "0000:", 1), "name": fields[1], "integrated": false, "memoryKind": "vram", "memory": memory(used, total), "loadPercent": load, "temperatureCelsius": bounded(get(5), 150), "loadSource": src})
	}
	return out
}
func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func counter(v any) *float64 { return bounded(number(v), math.MaxFloat64) }
func parseIntel(value any, now int64) ([]*j.Object, error) {
	s := object(value)
	if s == nil {
		return nil, errors.New("Invalid Intel telemetry file")
	}
	stamp := number(s.Get("sampledAt"))
	if stamp == nil {
		return nil, errors.New("Invalid Intel telemetry timestamp")
	}
	if float64(now)-*stamp > 6000 || *stamp > float64(now)+2000 {
		return nil, errors.New("Intel telemetry sample is stale")
	}
	if err := s.Get("error"); err != nil && err != false && err != "" && err != float64(0) {
		if message, ok := err.(string); ok {
			return nil, errors.New(message)
		}
		return nil, errors.New("Intel telemetry collection failed")
	}
	devices, _ := s.Get("devices").([]any)
	if len(devices) == 0 {
		return nil, errors.New("No Intel device telemetry available")
	}
	out := []*j.Object{}
	for _, v := range devices {
		d := object(v)
		id, _ := d.Get("id").(string)
		if !pciRE.MatchString(id) {
			continue
		}
		load := bounded(counter(d.Get("loadPercent")), 100)
		if d.Get("loadSource") != "device" {
			load = nil
		}
		var src, reason any
		if load != nil {
			src = "device"
		} else {
			reason = "Intel engine activity counters unavailable"
			if s, ok := d.Get("loadError").(string); ok {
				reason = s
			}
		}
		out = append(out, j.New("id", id, "usedBytes", scalar(counter(d.Get("usedBytes"))), "totalBytes", scalar(counter(d.Get("totalBytes"))), "loadPercent", scalar(load), "loadSource", src, "loadError", reason))
	}
	return out, nil
}
func (e *Engine) intel() []*j.Object {
	reason := "Intel host telemetry service is unavailable"
	for _, path := range e.config.IntelMetricsPaths {
		s, err := e.readText(path, 2*time.Second)
		if err == nil {
			var value any
			value, err = j.Decode([]byte(s))
			if err == nil {
				var devices []*j.Object
				devices, err = parseIntel(value, e.now().UnixMilli())
				if err == nil {
					return devices
				}
			}
		}
		if !errors.Is(err, syscall.ENOENT) {
			reason = err.Error()
			break
		}
	}
	data, err := e.command("python3", e.config.IntelHelper)
	if err != nil {
		return nil
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil
	}
	devices, ok := value.([]any)
	if !ok {
		return nil
	}
	out := []*j.Object{}
	for _, value := range devices {
		if d := object(value); d != nil {
			d.Set("loadPercent", nil)
			d.Set("loadSource", nil)
			d.Set("loadError", reason)
			out = append(out, d)
		}
	}
	return out
}
func (e *Engine) gpus() []map[string]any {
	nvidia := make(chan []map[string]any, 1)
	go func() {
		data, _ := e.command("nvidia-smi", "--query-gpu=pci.bus_id,name,memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits")
		nvidia <- parseNvidia(string(data))
	}()
	var once sync.Once
	var intel []*j.Object
	others := parallel(e.names("/sys/class/drm", 1500*time.Millisecond), func(card string) map[string]any {
		if !cardRE.MatchString(card) {
			return nil
		}
		value, _ := within(e.ctx, 2*time.Second, func() (map[string]any, error) {
			path := "/sys/class/drm/" + card + "/device"
			vendorReady := make(chan string, 1)
			go func() { vendor, _ := e.text(path + "/vendor"); vendorReady <- vendor }()
			real, err := source(e, "real:"+path, 750*time.Millisecond, func() (string, error) { return storage.CanonicalPath(e.path(path)) })
			if err != nil {
				return nil, err
			}
			vendor := <-vendorReady
			if vendor == "" {
				return nil, nil
			}
			id := filepath.Base(real)
			var im *j.Object
			if vendor == "0x8086" {
				once.Do(func() { intel = e.intel() })
				for _, d := range intel {
					if d.Get("id") == id {
						im = d
						break
					}
				}
			}
			temperatureReady := make(chan *float64, 1)
			go func() {
				value, _ := within(e.ctx, 1500*time.Millisecond, func() (*float64, error) { return e.gpuTemperature(path), nil })
				temperatureReady <- value
			}()
			values := parallel([]string{"mem_info_vram_used", "mem_info_vram_total", "mem_info_gtt_used", "mem_info_gtt_total", "gpu_busy_percent"}, func(name string) *float64 { return e.counter(path + "/" + name) })
			used, total, gttUsed, gttTotal, load := values[0], values[1], values[2], values[3], values[4]
			intelTotal := number(im.Get("totalBytes"))
			if im != nil {
				if n := number(im.Get("usedBytes")); n != nil {
					used = n
				}
				if intelTotal != nil {
					total = intelTotal
				}
				if n := number(im.Get("loadPercent")); n != nil {
					load = n
				}
			}
			integrated := vendor == "0x1002" && values[1] != nil && *values[1] <= 1024*1024*1024 || vendor == "0x8086" && im != nil && (intelTotal == nil || *intelTotal == 0)
			kind := "vram"
			mem := memory(used, total)
			if integrated {
				kind = "shared"
				if gttTotal != nil {
					var sum *float64
					if values[0] != nil && gttUsed != nil {
						n := *values[0] + *gttUsed
						sum = &n
					}
					n := *gttTotal
					if values[1] != nil {
						n += *values[1]
					}
					mem = memory(sum, &n)
				}
			}
			load = bounded(load, 100)
			var src any
			if load != nil {
				src = "device"
				if im != nil && im.Get("loadSource") != nil {
					src = im.Get("loadSource")
				}
			}
			name := map[string]string{"0x10de": "NVIDIA GPU", "0x8086": "Intel GPU", "0x1002": "AMD GPU"}[vendor]
			if name == "" {
				name = "GPU"
			}
			gpu := map[string]any{"id": id, "name": name, "integrated": integrated, "memoryKind": kind, "memory": mem, "loadPercent": load, "temperatureCelsius": <-temperatureReady, "loadSource": src}
			if vendor == "0x8086" {
				var reason any
				if load == nil {
					reason = "Intel device telemetry unavailable"
					if im != nil && im.Get("loadError") != nil {
						reason = im.Get("loadError")
					}
				}
				gpu["loadError"] = reason
			}
			return gpu, nil
		})
		return value
	})
	out := <-nvidia
	nvidiaRows := out
	for _, gpu := range out {
		if number(gpu["temperatureCelsius"]) == nil {
			for _, other := range others {
				if other != nil && other["id"] == gpu["id"] {
					gpu["temperatureCelsius"] = other["temperatureCelsius"]
					break
				}
			}
		}
	}
	for _, gpu := range others {
		if gpu == nil {
			continue
		}
		found := false
		for _, n := range nvidiaRows {
			if n["id"] == gpu["id"] {
				found = true
				break
			}
		}
		if !found {
			out = append(out, gpu)
		}
	}
	sort.SliceStable(out, func(i, k int) bool {
		a, b := out[i], out[k]
		if a["integrated"] != b["integrated"] {
			return !a["integrated"].(bool)
		}
		return a["id"].(string) < b["id"].(string)
	})
	return out
}
func (e *Engine) sample() *Metrics {
	out := &Metrics{GPUs: []map[string]any{}}
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); out.GPUs = e.gpus() }()
	go func() {
		defer wg.Done()
		out.RAM, _ = within(e.ctx, 2*time.Second, func() (Memory, error) { return e.ram(), nil })
	}()
	go func() {
		defer wg.Done()
		type temps struct{ cpu, ram *float64 }
		v, _ := within(e.ctx, 2*time.Second, func() (temps, error) { a, b := e.temperatures(); return temps{a, b}, nil })
		out.CPUTemperature, out.RAMTemperature = v.cpu, v.ram
	}()
	wg.Wait()
	current := e.cpu()
	if current != nil && e.previous != nil {
		elapsed := current.total - e.previous.total
		used := elapsed - (current.idle - e.previous.idle)
		out.CPU = utilization(&used, &elapsed)
	}
	if current != nil {
		e.previous = current
	}
	out.SampledAt = e.now().UnixMilli()
	return out
}
func (e *Engine) Metrics(ctx context.Context) (*Metrics, error) {
	e.mu.Lock()
	if e.cached != nil && e.now().UnixMilli()-e.cached.SampledAt < 1500 {
		out := e.cached
		e.mu.Unlock()
		return out, nil
	}
	if e.pending == nil {
		e.pending = make(chan struct{})
		go func() {
			out := e.sample()
			e.mu.Lock()
			e.cached = out
			close(e.pending)
			e.pending = nil
			e.mu.Unlock()
		}()
	}
	done := e.pending
	e.mu.Unlock()
	select {
	case <-done:
		e.mu.Lock()
		out := e.cached
		e.mu.Unlock()
		return out, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-e.ctx.Done():
		return nil, e.ctx.Err()
	}
}
