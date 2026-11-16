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

// DefaultMaxBuffer is the shared per-stream command capture safeguard.
const DefaultMaxBuffer = 8 * 1024 * 1024
const stopGrace = 250 * time.Millisecond

type Request struct {
	Terminal              bool                       `json:"terminal"`
	Command               string                     `json:"command"`
	File                  string                     `json:"file"`
	Args                  []string                   `json:"args"`
	Cwd                   string                     `json:"cwd"`
	Directory             *storage.DirectoryIdentity `json:"directory,omitempty"`
	Env                   map[string]any             `json:"env"`
	ReplaceEnv            bool                       `json:"replaceEnv"`
	OwnDescendantSessions bool                       `json:"ownDescendantSessions,omitempty"`
	MaxBuffer             any                        `json:"maxBuffer"`
	Binary                bool                       `json:"binary"`
	TimeoutMs             any                        `json:"timeoutMs"`
	Cols                  any                        `json:"cols"`
	Rows                  any                        `json:"rows"`
}
type Control struct {
	Type  string `json:"type"`
	Data  any    `json:"data"`
	Cols  any    `json:"cols"`
	Rows  any    `json:"rows"`
	Bytes any    `json:"bytes"`
}
type Result struct {
	Stdout         string  `json:"stdout"`
	Stderr         string  `json:"stderr"`
	ExitCode       *int    `json:"exitCode"`
	TimedOut       bool    `json:"timedOut"`
	Signal         *string `json:"signal"`
	Cancelled      bool    `json:"cancelled,omitempty"`
	BufferExceeded bool    `json:"bufferExceeded,omitempty"`
	StdoutBytes    []byte  `json:"stdoutBytes,omitempty"`
	StderrBytes    []byte  `json:"stderrBytes,omitempty"`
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
	result := RunRequest(ctx, q, controls, emit)
	emit(Event{Type: "result", Result: &result})
	return nil
}

func environment(overrides map[string]any, replace bool) []string {
	values := map[string]string{}
	if !replace {
		for _, entry := range os.Environ() {
			key, value, _ := strings.Cut(entry, "=")
			values[key] = value
		}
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

// Command executes an argument vector without a shell. Stdout may stream directly
// to a caller-owned file; capture limits and process cleanup remain shared.
type Command struct {
	File                  string
	Args                  []string
	Stdin                 io.Reader
	Cwd                   string
	Env                   map[string]any
	ReplaceEnv            bool // Env is complete, including executable lookup; false inherits the host.
	OwnDescendantSessions bool // Runtime-owned helpers also own their internally created sessions.
	Timeout               time.Duration
	MaxBuffer             int
	Stdout                io.Writer
}
type Output struct {
	Stdout, Stderr      []byte
	ExitCode            *int
	TimedOut, Cancelled bool
	BufferExceeded      bool
	Signal              *string
}

// RunRequest applies the same shell/argv, environment, capture and cancellation
// contract for an embedded physical owner as for the private process worker.
func RunRequest(ctx context.Context, q Request, controls <-chan Control, emit func(Event) bool) Result {
	if q.Command == "" && q.File == "" {
		return Result{Stderr: "The argument 'file' cannot be empty. Received ''"}
	}
	file, args := q.File, q.Args
	if file == "" {
		file, args = "/bin/sh", []string{"-c", q.Command}
	}
	out, err := Run(ctx, Command{File: file, Args: args, Cwd: q.Cwd, Env: q.Env, ReplaceEnv: q.ReplaceEnv, OwnDescendantSessions: q.OwnDescendantSessions, MaxBuffer: int(number(q.MaxBuffer)), Timeout: time.Duration(number(q.TimeoutMs) * float64(time.Millisecond))}, controls, emit)
	if err != nil {
		return launchFailure(ctx, q.Cwd, err)
	}
	result := Result{ExitCode: out.ExitCode, TimedOut: out.TimedOut, Cancelled: out.Cancelled, Signal: out.Signal}
	if q.Binary {
		result.StdoutBytes, result.StderrBytes, result.BufferExceeded = out.Stdout, out.Stderr, out.BufferExceeded
	} else {
		result.Stdout, result.Stderr = utf8Text(out.Stdout), utf8Text(out.Stderr)
	}
	return result
}

func Run(ctx context.Context, q Command, controls <-chan Control, emit func(Event) bool) (Output, error) {
	result := Output{}
	limit := q.MaxBuffer
	if limit <= 0 {
		limit = DefaultMaxBuffer
	}
	overflowMessage := fmt.Sprintf("Command output exceeded %d bytes", limit)
	if limit == DefaultMaxBuffer {
		overflowMessage = "Command output exceeded 8 MiB"
	}
	overflow := make(chan struct{}, 1)
	stdout, stderr := &capture{overflow: overflow, limit: limit, output: q.Stdout}, &capture{overflow: overflow, limit: limit}
	file, err := executable(q)
	if err != nil {
		return result, err
	}
	cmd := exec.Command(file, q.Args...)
	cmd.Stdin = q.Stdin
	cmd.Dir = q.Cwd
	cmd.Env = environment(q.Env, q.ReplaceEnv)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	outRead, outWrite, err := os.Pipe()
	if err != nil {
		return result, err
	}
	errRead, errWrite, err := os.Pipe()
	if err != nil {
		outRead.Close()
		outWrite.Close()
		return result, err
	}
	var readers sync.WaitGroup
	readers.Add(2)
	readErrors := make(chan error, 2)
	go func() {
		defer readers.Done()
		if _, err := io.Copy(stdout, outRead); err != nil {
			readErrors <- err
		}
	}()
	go func() {
		defer readers.Done()
		if _, err := io.Copy(stderr, errRead); err != nil {
			readErrors <- err
		}
	}()
	defer func() { outRead.Close(); outWrite.Close(); errRead.Close(); errWrite.Close(); readers.Wait() }()
	cmd.Stdout = outWrite
	cmd.Stderr = errWrite
	if _, err = start(ctx, cmd, controls, emit, func() { outWrite.Close(); errWrite.Close() }); err != nil {
		return result, err
	}

	pid := cmd.Process.Pid
	finished := make(chan error, 1)
	go func() { err := cmd.Wait(); readers.Wait(); finished <- err }()
	var deadline <-chan time.Time
	if q.Timeout > 0 {
		timer := time.NewTimer(q.Timeout)
		defer timer.Stop()
		deadline = timer.C
	}
	failure := ""
	var runError error
	completed := false
	select {
	case <-finished:
		completed = true
		// Output may have overflowed concurrently with process completion.
		select {
		case <-overflow:
			failure = overflowMessage
			result.BufferExceeded = true
		default:
		}
	case runError = <-readErrors:
		failure = runError.Error()
	case <-ctx.Done():
		result.Cancelled = true
		failure = "The operation was aborted"
	case <-deadline:
		result.TimedOut = true
		failure = "Command timed out"
	case <-overflow:
		failure = overflowMessage
		result.BufferExceeded = true
	}
	if failure != "" {
		stop := stopSession(pid, syscall.SIGTERM, q.OwnDescendantSessions)
		time.Sleep(stopGrace)
		stop(syscall.SIGKILL)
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
	if completed && runError == nil {
		select {
		case runError = <-readErrors:
		default:
		}
	}
	result.Stdout, result.Stderr = stdout.data, stderr.data
	if len(result.Stderr) == 0 {
		result.Stderr = []byte(failure)
	}
	return result, runError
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
	data        []byte
	size, limit int
	output      io.Writer
	overflow    chan<- struct{}
}

func (c *capture) Write(p []byte) (int, error) {
	room := c.limit - c.size
	part := p[:min(room, len(p))]
	if c.output != nil {
		n, err := c.output.Write(part)
		c.size += n
		if err != nil {
			return n, err
		}
		if n != len(part) {
			return n, io.ErrShortWrite
		}
	} else {
		c.data = append(c.data, part...)
		c.size += len(part)
	}
	if len(p) > room {
		select {
		case c.overflow <- struct{}{}:
		default:
		}
	}
	return len(p), nil
}

// Keep identities through the grace period: a descendant may create its own
// session, and its parent may exit before the final signal. Only callers owning
// those internal sessions opt in; other detached work remains independent.
func stopSession(id int, signal syscall.Signal, descendants bool) func(syscall.Signal) {
	type processIdentity struct {
		birth string
		group int
	}
	held := map[int]processIdentity{}
	stop := func(signal syscall.Signal) {
		entries, err := storage.ReadDir("/proc")
		if err != nil {
			_ = syscall.Kill(-id, signal)
			return
		}
		rows := map[int][]string{}
		children := map[int][]int{}
		queue := []int{}
		if !descendants {
			clear(held)
		}
		for _, entry := range entries {
			pid, err := strconv.Atoi(entry.Name())
			if err != nil {
				continue
			}
			fields := processFields(pid)
			if len(fields) <= 19 {
				continue
			}
			rows[pid] = fields
			if descendants {
				parent, _ := strconv.Atoi(fields[1])
				children[parent] = append(children[parent], pid)
			}
			if previous, ok := held[pid]; ok && descendants && previous.birth == fields[19] {
				queue = append(queue, pid)
			}
		}
		for pid, fields := range rows {
			if fields[3] == strconv.Itoa(id) {
				queue = append(queue, pid)
			}
		}
		seen := map[int]bool{}
		for len(queue) > 0 {
			pid := queue[0]
			queue = queue[1:]
			if seen[pid] {
				continue
			}
			seen[pid] = true
			fields := rows[pid]
			group, _ := strconv.Atoi(fields[2])
			if group > 0 {
				held[pid] = processIdentity{birth: fields[19], group: group}
			}
			if descendants {
				queue = append(queue, children[pid]...)
			}
		}
		groups := map[int]bool{}
		for pid, identity := range held {
			fields := processFields(pid)
			if len(fields) > 19 && fields[19] == identity.birth && fields[2] == strconv.Itoa(identity.group) {
				groups[identity.group] = true
			}
		}
		for group := range groups {
			_ = syscall.Kill(-group, signal)
		}
	}
	stop(signal)
	return stop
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
	return cleanup(pid, started, false)
}

// CleanupDescendants also cleans sessions created inside a runtime-owned helper.
func CleanupDescendants(pid int, started string) error {
	return cleanup(pid, started, true)
}

func cleanup(pid int, started string, descendants bool) error {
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
	stop := stopSession(pid, syscall.SIGTERM, descendants)
	time.Sleep(stopGrace)
	stop(syscall.SIGKILL)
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
