// Package process owns one command or terminal per private native invocation.
package process

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/aristath/go-storage"
	"golang.org/x/sys/unix"
	"golang.org/x/text/encoding/unicode"
)

const captureLimit = 8 * 1024 * 1024
const stopGrace = 250 * time.Millisecond

type Request struct {
	Terminal  bool           `json:"terminal"`
	Command   string         `json:"command"`
	Cwd       string         `json:"cwd"`
	Env       map[string]any `json:"env"`
	TimeoutMs any            `json:"timeoutMs"`
	Cols      any            `json:"cols"`
	Rows      any            `json:"rows"`
}
type Control struct {
	Type  string `json:"type"`
	Data  any    `json:"data"`
	Cols  any    `json:"cols"`
	Rows  any    `json:"rows"`
	Bytes any    `json:"bytes"`
}
type Result struct {
	Stdout    string  `json:"stdout"`
	Stderr    string  `json:"stderr"`
	ExitCode  *int    `json:"exitCode"`
	TimedOut  bool    `json:"timedOut"`
	Signal    *string `json:"signal"`
	Cancelled bool    `json:"cancelled,omitempty"`
}
type Event struct {
	Type     string  `json:"type"`
	Data     string  `json:"data,omitempty"`
	Result   *Result `json:"result,omitempty"`
	ExitCode int     `json:"exitCode"`
	PID      int     `json:"pid,omitempty"`
	Birth    string  `json:"birth,omitempty"`
}

// Serve never replays a request. EOF means its application owner has left.
func Serve(parent context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	if closer, ok := input.(io.Closer); ok {
		go func() { <-ctx.Done(); closer.Close() }()
	}
	decoder := json.NewDecoder(input)
	var q Request
	if err := decoder.Decode(&q); err != nil {
		return err
	}
	controls := make(chan Control)
	go func() {
		defer cancel()
		for {
			var c Control
			if err := decoder.Decode(&c); err != nil {
				return
			}
			if c.Type == "cancel" {
				return
			}
			select {
			case controls <- c:
			case <-ctx.Done():
				return
			}
		}
	}()
	encoder := json.NewEncoder(output)
	var writing sync.Mutex
	emit := func(e Event) bool {
		writing.Lock()
		defer writing.Unlock()
		if encoder.Encode(e) != nil {
			cancel()
			return false
		}
		return true
	}
	if q.Terminal {
		return terminal(ctx, q, controls, emit)
	}
	result := command(ctx, q, controls, emit)
	emit(Event{Type: "result", Result: &result})
	return nil
}

func environment(overrides map[string]any) []string {
	values := map[string]string{}
	for _, entry := range os.Environ() {
		key, value, _ := strings.Cut(entry, "=")
		values[key] = value
	}
	for key, value := range overrides {
		if value == nil {
			delete(values, key)
		} else {
			values[key] = fmt.Sprint(value)
		}
	}
	env := make([]string, 0, len(values))
	for key, value := range values {
		env = append(env, key+"="+value)
	}
	return env
}
func utf8Text(data []byte) string {
	// Decode invalid byte sequences with the same replacement semantics as Node.
	value, _ := unicode.UTF8.NewDecoder().String(string(data))
	return value
}
func command(ctx context.Context, q Request, controls <-chan Control, emit func(Event) bool) Result {
	result := Result{}
	if q.Command == "" {
		result.Stderr = "The argument 'file' cannot be empty. Received ''"
		return result
	}
	overflow := make(chan struct{}, 1)
	stdout, stderr := &capture{overflow: overflow}, &capture{overflow: overflow}
	cmd := exec.Command("/bin/sh", "-c", q.Command)
	cmd.Dir = q.Cwd
	cmd.Env = environment(q.Env)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	outRead, outWrite, err := os.Pipe()
	if err != nil {
		return launchFailure(ctx, q.Cwd, err)
	}
	errRead, errWrite, err := os.Pipe()
	if err != nil {
		outRead.Close()
		outWrite.Close()
		return launchFailure(ctx, q.Cwd, err)
	}
	var readers sync.WaitGroup
	readers.Add(2)
	go func() { defer readers.Done(); _, _ = io.Copy(stdout, outRead) }()
	go func() { defer readers.Done(); _, _ = io.Copy(stderr, errRead) }()
	defer func() { outRead.Close(); outWrite.Close(); errRead.Close(); errWrite.Close(); readers.Wait() }()
	cmd.Stdout = outWrite
	cmd.Stderr = errWrite
	if _, err = start(ctx, cmd, controls, emit, func() { outWrite.Close(); errWrite.Close() }); err != nil {
		return launchFailure(ctx, q.Cwd, err)
	}

	pid := cmd.Process.Pid
	finished := make(chan error, 1)
	go func() { err := cmd.Wait(); readers.Wait(); finished <- err }()
	var deadline <-chan time.Time
	if timeout := number(q.TimeoutMs); timeout > 0 {
		timer := time.NewTimer(time.Duration(timeout * float64(time.Millisecond)))
		defer timer.Stop()
		deadline = timer.C
	}
	failure := ""
	completed := false
	select {
	case <-finished:
		completed = true
		// Output may have overflowed concurrently with process completion.
		select {
		case <-overflow:
			failure = "Command output exceeded 8 MiB"
		default:
		}
	case <-ctx.Done():
		result.Cancelled = true
		failure = "The operation was aborted"
	case <-deadline:
		result.TimedOut = true
		failure = "Command timed out"
	case <-overflow:
		failure = "Command output exceeded 8 MiB"
	}
	if failure != "" {
		stopSession(pid, syscall.SIGTERM)
		time.Sleep(stopGrace)
		stopSession(pid, syscall.SIGKILL)
		outRead.Close()
		errRead.Close()
		// Wait includes draining both streams, including inherited pipes.
		if !completed {
			<-finished
		}
	}
	if state := cmd.ProcessState; state != nil {
		status := state.Sys().(syscall.WaitStatus)
		if status.Signaled() {
			name := unix.SignalName(status.Signal())
			result.Signal = &name
		} else if failure == "" {
			code := state.ExitCode()
			result.ExitCode = &code
		}
	}
	result.Stdout = utf8Text(stdout.data)
	result.Stderr = utf8Text(stderr.data)
	if result.Stderr == "" {
		result.Stderr = failure
	}
	return result
}

func launchFailure(ctx context.Context, cwd string, err error) Result {
	result := Result{Stderr: err.Error()}
	if ctx.Err() != nil {
		result.Cancelled = true
		result.Stderr = "The operation was aborted"
		return result
	}
	if cwd != "" {
		result.Stderr = fmt.Sprintf("Cannot start command in %q: %v", cwd, err)
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		code := -int(errno)
		result.ExitCode = &code
	}
	return result
}

type capture struct {
	data     []byte
	overflow chan<- struct{}
}

func (c *capture) Write(p []byte) (int, error) {
	room := captureLimit - len(c.data)
	c.data = append(c.data, p[:min(room, len(p))]...)
	if len(p) > room {
		select {
		case c.overflow <- struct{}{}:
		default:
		}
	}
	return len(p), nil
}

// Terminals create job-control groups inside their session. Stop only that
// session, including foreground jobs and descendants that ignore shell signals.
func stopSession(id int, signal syscall.Signal) {
	entries, err := storage.ReadDir("/proc")
	if err != nil {
		_ = syscall.Kill(-id, signal)
		return
	}
	groups := map[int]bool{}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		fields := processFields(pid)
		if len(fields) < 4 || fields[3] != strconv.Itoa(id) {
			continue
		}
		group, _ := strconv.Atoi(fields[2])
		if group > 0 {
			groups[group] = true
		}
	}
	for group := range groups {
		_ = syscall.Kill(-group, signal)
	}
}
func processFields(pid int) []string {
	raw, err := storage.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return nil
	}
	end := strings.LastIndexByte(string(raw), ')')
	if end < 0 {
		return nil
	}
	return strings.Fields(string(raw[end+1:]))
}
func birth(pid int) string {
	fields := processFields(pid)
	if len(fields) > 19 {
		return fields[19]
	}
	return ""
}

// Cleanup is used only after an interrupted native owner, never to retry work.
// A reused leader PID is not authority to terminate another session.
func Cleanup(pid int, started string) error {
	if pid <= 1 || started == "" {
		return errors.New("Missing process identity")
	}
	if current := birth(pid); current != "" {
		if current != started {
			return errors.New("Process identity changed")
		}
	} else if syscall.Kill(pid, 0) != syscall.ESRCH {
		return errors.New("Process identity is unavailable")
	}
	stopSession(pid, syscall.SIGTERM)
	time.Sleep(stopGrace)
	stopSession(pid, syscall.SIGKILL)
	return nil
}

func number(value any) float64 {
	switch v := value.(type) {
	case float64:
		return v
	case string:
		text := strings.TrimSpace(v)
		prefix := strings.ToLower(text)
		if strings.HasPrefix(prefix, "0x") || strings.HasPrefix(prefix, "0o") || strings.HasPrefix(prefix, "0b") {
			n, _ := strconv.ParseUint(text, 0, 64)
			return float64(n)
		}
		n, _ := strconv.ParseFloat(text, 64)
		return n
	default:
		return 0
	}
}
func dimension(value any, fallback int) int {
	n := number(value)
	if n >= 2 && n <= 1000 && n == float64(int(n)) {
		return int(n)
	}
	return fallback
}

// Gate retains only an acknowledgement count, never terminal history.
type gate struct {
	sync.Mutex
	pending int
	paused  bool
	changed chan struct{}
}

func (g *gate) account(n int) {
	g.Lock()
	defer g.Unlock()
	g.pending += n
	if g.pending > 128*1024 {
		g.paused = true
	}
}
func (g *gate) acknowledge(n int) {
	g.Lock()
	defer g.Unlock()
	g.pending = max(0, g.pending-n)
	if g.paused && g.pending < 32*1024 {
		g.paused = false
		close(g.changed)
		g.changed = make(chan struct{})
	}
}
func (g *gate) wait(ctx context.Context) bool {
	for {
		g.Lock()
		paused, ch := g.paused, g.changed
		g.Unlock()
		if !paused {
			return ctx.Err() == nil
		}
		select {
		case <-ctx.Done():
			return false
		case <-ch:
		}
	}
}
