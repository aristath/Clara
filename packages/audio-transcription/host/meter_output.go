package host

import (
	"context"
	"encoding/binary"
	"io"
	"math"
	"strings"
	"sync"
	"time"
)

type outputMonitor struct {
	user, source string
	cancel       context.CancelFunc
	done         chan struct{}
	peak         float64
	updated      time.Time
}
type outputMeters struct {
	r         *Runtime
	ctx       context.Context
	cancel    context.CancelFunc
	done      chan struct{}
	wake      chan struct{}
	mu        sync.Mutex
	users     map[string]bool
	monitors  map[string]*outputMonitor
	available bool
}

// SetOutputUsers never opens a microphone. Only subscribed Clara sink inputs
// get monitor readers, and the last unsubscribe reaps all of those readers.
func (r *Runtime) SetOutputUsers(users []string) {
	r.meterMu.Lock()
	defer r.meterMu.Unlock()
	m := r.outputMeters
	if len(users) == 0 {
		if m != nil {
			m.cancel()
			<-m.done
			r.outputMeters = nil
		}
		return
	}
	if m == nil {
		ctx, cancel := context.WithCancel(r.ctx)
		m = &outputMeters{r: r, ctx: ctx, cancel: cancel, done: make(chan struct{}), wake: make(chan struct{}, 1), users: map[string]bool{}, monitors: map[string]*outputMonitor{}, available: true}
		r.outputMeters = m
		// Install subscriptions before the first scan.
		defer func() { go m.run() }()
	}
	m.mu.Lock()
	m.users = map[string]bool{}
	for _, user := range users {
		m.users[user] = true
	}
	m.mu.Unlock()
	m.schedule()
}
func (m *outputMeters) schedule() {
	select {
	case m.wake <- struct{}{}:
	default:
	}
}
func (r *Runtime) outputLevels(reset bool) map[string]Level {
	r.meterMu.Lock()
	defer r.meterMu.Unlock()
	out := map[string]Level{}
	m := r.outputMeters
	if m == nil {
		return out
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	for user := range m.users {
		level := Level{Available: m.available}
		for _, monitor := range m.monitors {
			if monitor.user == user && now.Sub(monitor.updated) < 200*time.Millisecond {
				level.Peak = math.Max(level.Peak, monitor.peak)
			}
		}
		out[user] = level
	}
	if reset {
		for _, monitor := range m.monitors {
			monitor.peak = 0
		}
	}
	return out
}

type meterEvents struct{ schedule func() }

func (e meterEvents) Write(p []byte) (int, error) {
	s := string(p)
	if strings.Contains(s, "on sink-input #") || strings.Contains(s, "on sink #") {
		e.schedule()
	}
	return len(p), nil
}

func (m *outputMeters) run() {
	defer close(m.done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var observer *process
	var observed chan error
	startObserver := func() {
		if observer != nil {
			return
		}
		observer = m.r.command(m.ctx, "pactl", "subscribe")
		observer.Stdout = meterEvents{m.schedule}
		observer.Stderr = io.Discard
		if err := observer.Start(); err != nil {
			observer = nil
			return
		}
		observed = make(chan error, 1)
		child := observer
		done := observed
		go func() { done <- child.Wait() }()
	}
	defer func() {
		m.cancel()
		if observer != nil {
			<-observed
		}
		m.mu.Lock()
		remaining := m.monitors
		m.monitors = map[string]*outputMonitor{}
		m.mu.Unlock()
		for _, monitor := range remaining {
			monitor.cancel()
		}
		for _, monitor := range remaining {
			<-monitor.done
		}
	}()
	for {
		select {
		case <-m.ctx.Done():
			return
		case <-observed:
			observer = nil
			observed = nil
		case <-ticker.C:
			startObserver()
			m.scan()
		case <-m.wake:
			// Coalesce a burst of PulseAudio topology events, as before.
			timer := time.NewTimer(25 * time.Millisecond)
			select {
			case <-m.ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			startObserver()
			m.scan()
		}
	}
}

func (m *outputMeters) scan() {
	type probe struct {
		data []byte
		err  error
	}
	inputs := make(chan probe, 1)
	go func() {
		data, err := m.r.output(m.ctx, 3*time.Second, 1024*1024, "pactl", "--format=json", "list", "sink-inputs")
		inputs <- probe{data, err}
	}()
	sinkData, sinkErr := m.r.output(m.ctx, 3*time.Second, 1024*1024, "pactl", "--format=json", "list", "sinks")
	input := <-inputs
	inputValue, inputErr := decode(input.data)
	sinkValue, sinkDecodeErr := decode(sinkData)
	available := input.err == nil && sinkErr == nil && inputErr == nil && sinkDecodeErr == nil
	_, inputRows := inputValue.([]any)
	_, sinkRows := sinkValue.([]any)
	available = available && inputRows && sinkRows
	sources := map[string]string{}
	if available {
		for _, v := range array(sinkValue) {
			sink := object(v)
			if sink == nil {
				continue
			}
			source := text(sink.Get("monitor_source_name"))
			if source == "" {
				source = text(sink.Get("monitor_source"))
			}
			if source == "" {
				source = text(sink.Get("name")) + ".monitor"
			}
			sources[text(sink.Get("index"))] = source
		}
	}
	m.mu.Lock()
	wanted := map[string]*outputMonitor{}
	if available {
		for _, v := range array(inputValue) {
			input := object(v)
			if input == nil {
				continue
			}
			props := object(input.Get("properties"))
			if props == nil {
				continue
			}
			user := text(props.Get("clara.user.id"))
			source := sources[text(input.Get("sink"))]
			media := text(props.Get("media.name"))
			if props.Get("application.name") != "Clara" || !m.users[user] || user == "" || source == "" || (media != "Clara speech" && media != "Clara breathing") {
				continue
			}
			id := text(input.Get("index"))
			if id == "" {
				continue
			}
			wanted[id] = &outputMonitor{user: user, source: source}
		}
	}
	m.available = available
	var stopped []*outputMonitor
	for id, monitor := range m.monitors {
		next := wanted[id]
		alive := true
		select {
		case <-monitor.done:
			alive = false
		default:
		}
		if next != nil && next.user == monitor.user && next.source == monitor.source && alive {
			delete(wanted, id)
			continue
		}
		delete(m.monitors, id)
		monitor.cancel()
		stopped = append(stopped, monitor)
	}
	m.mu.Unlock()
	for _, monitor := range stopped {
		<-monitor.done
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctx.Err() != nil {
		return
	}
	for id, monitor := range wanted {
		if !m.users[monitor.user] {
			continue
		}
		ctx, cancel := context.WithCancel(m.ctx)
		monitor.cancel = cancel
		monitor.done = make(chan struct{})
		m.monitors[id] = monitor
		go m.read(ctx, id, monitor)
	}
}
func (m *outputMeters) read(ctx context.Context, id string, monitor *outputMonitor) {
	defer close(monitor.done)
	cmd := m.r.command(ctx, "parec", "--monitor-stream="+id, "--device="+monitor.source, "--raw", "--format=float32le", "--rate=24000", "--channels=2", "--latency-msec=30", "--process-time-msec=15", "--client-name=Clara playback meter")
	cmd.Stderr = io.Discard
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	if err = cmd.Start(); err != nil {
		return
	}
	defer func() { monitor.cancel(); _ = cmd.Wait() }()
	data := make([]byte, 8192+3)
	tail := 0
	for {
		n, err := pipe.Read(data[tail:])
		end := (tail + n) / 4 * 4
		peak := 0.0
		for i := 0; i < end; i += 4 {
			sample := math.Abs(float64(math.Float32frombits(binary.LittleEndian.Uint32(data[i:]))))
			if !math.IsNaN(sample) && !math.IsInf(sample, 0) {
				peak = math.Max(peak, sample)
			}
		}
		if n > 0 {
			m.mu.Lock()
			monitor.peak = math.Max(monitor.peak, math.Min(1, peak))
			monitor.updated = time.Now()
			m.mu.Unlock()
		}
		tail = copy(data, data[end:tail+n])
		if err != nil {
			return
		}
	}
}
