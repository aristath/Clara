package process

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/aristath/go-storage"
	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

// ValidTerminalControl is shared by the WebSocket boundary and PTY owner.
// Input semantics and numeric acknowledgement normalization live here once.
func ValidTerminalControl(c Control) bool {
	switch c.Type {
	case "input":
		_, ok := c.Data.(string)
		return ok
	case "resize":
		return true
	case "ack":
		n := number(c.Bytes)
		return n > 0 && n <= 9007199254740991 && n == float64(int64(n))
	default:
		return false
	}
}

// PrepareTerminal binds the application's selected workspace in the actual
// execution environment. A lost directory is never replaced with HOME.
func PrepareTerminal(cwd string) (Request, error) {
	cwd, err := filepath.Abs(cwd)
	if err != nil {
		return Request{}, err
	}
	path, err := storage.CanonicalPath(cwd)
	if err != nil {
		return Request{}, err
	}
	directory, err := storage.SnapshotDirectory(path)
	if err != nil {
		return Request{}, err
	}
	return Request{Terminal: true, Cwd: cwd, Directory: directory}, nil
}

func terminal(ctx context.Context, q Request, controls <-chan Control, emit func(Event) bool) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cwd := q.Cwd
	var pinned *os.File
	if q.Directory != nil {
		path, err := storage.CanonicalPath(cwd)
		if err != nil {
			return err
		}
		if path != q.Directory.Path {
			return fmt.Errorf("Terminal workspace changed before admission")
		}
		root, err := q.Directory.OpenRoot()
		if err != nil {
			return err
		}
		defer root.Close()
		pinned, err = storage.OpenFileInRoot(root, ".", os.O_RDONLY, 0)
		if err != nil {
			return err
		}
		defer pinned.Close()
	} else if info, err := storage.Stat(cwd); err != nil || !info.IsDir() {
		cwd, _ = os.UserHomeDir()
	}
	cmd := exec.Command("/bin/bash", "-l")
	cmd.Dir = cwd
	if pinned != nil {
		cmd.Dir = storage.DescriptorPath(pinned)
	}
	if q.Env == nil {
		q.Env = map[string]any{}
	}
	q.Env["TERM"] = "xterm-256color"
	q.Env["COLORTERM"] = "truecolor"
	q.Env["PWD"] = cwd
	cmd.Env = environment(q.Env, false)
	master, slave, err := pty.Open()
	if err != nil {
		return err
	}
	defer slave.Close()
	// pty.Open's ioctls expose a blocking descriptor. Give Go's poller its
	// own nonblocking handle so closing cancels both reads and writes.
	fd, err := unix.FcntlInt(master.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	master.Close()
	if err != nil {
		return err
	}
	if err = unix.SetNonblock(fd, true); err != nil {
		unix.Close(fd)
		return err
	}
	master = os.NewFile(uintptr(fd), "pty-master")
	defer master.Close()
	if err = terminalModes(master); err != nil {
		return err
	}
	cols, rows := dimension(q.Cols, 80), dimension(q.Rows, 24)
	if err = pty.Setsize(master, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}); err != nil {
		return err
	}
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	initial, err := start(ctx, cmd, controls, emit, func() { slave.Close() })
	if err != nil {
		return err
	}
	pid := cmd.Process.Pid
	flow := &gate{changed: make(chan struct{})}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	// Drain final output after shell exit, without waiting indefinitely on
	// descendants retaining the slave or missing browser acknowledgements.
	go func() {
		select {
		case <-exited:
			timer := time.NewTimer(200 * time.Millisecond)
			defer timer.Stop()
			select {
			case <-timer.C:
				cancel()
			case <-ctx.Done():
			}
		case <-ctx.Done():
		}
	}()
	inputs := make(chan string)
	go func() {
		defer cancel()
		for {
			select {
			case <-ctx.Done():
				return
			case data := <-inputs:
				if _, err := io.WriteString(master, data); err != nil {
					return
				}
			}
		}
	}()
	go func() {
		defer cancel()
		var queued []string
		queuedBytes := 0
		for {
			var forward chan<- string
			var next string
			if len(queued) > 0 {
				forward = inputs
				next = queued[0]
			}
			var c Control
			if len(initial) > 0 {
				c = initial[0]
				initial[0] = Control{}
				initial = initial[1:]
			} else {
				select {
				case forward <- next:
					queuedBytes -= len(next)
					queued[0] = ""
					queued = queued[1:]
					continue
				case <-ctx.Done():
					return
				case c = <-controls:
				}
			}

			if !ValidTerminalControl(c) {
				emit(Event{Type: "invalid"})
				return
			}
			switch c.Type {
			case "input":
				data := c.Data.(string)
				// A blocked shell must not turn the private control reader into
				// an unbounded input buffer. Reuse the process capture safeguard.
				if len(data) > DefaultMaxBuffer-queuedBytes {
					emit(Event{Type: "invalid"})
					return
				}
				queued = append(queued, data)
				queuedBytes += len(data)
			case "resize":
				if pty.Setsize(master, &pty.Winsize{Cols: uint16(dimension(c.Cols, cols)), Rows: uint16(dimension(c.Rows, rows))}) != nil {
					return
				}
			case "ack":
				n := number(c.Bytes)
				flow.acknowledge(int(n))
			}
		}
	}()
	cleaned := make(chan struct{})
	go func() {
		<-ctx.Done()
		stop := stopSession(pid, syscall.SIGHUP, false)
		master.Close()
		time.Sleep(stopGrace)
		stop(syscall.SIGKILL)
		close(cleaned)
	}()
	var carry []byte
	buf := make([]byte, 16*1024)
	for flow.wait(ctx) {
		n, err := master.Read(buf)
		carry = append(carry, buf[:n]...)
		end := 0
		for end < len(carry) && utf8.FullRune(carry[end:]) {
			_, size := utf8.DecodeRune(carry[end:])
			end += size
		}
		if err != nil {
			end = len(carry)
		}
		if end > 0 {
			text := utf8Text(carry[:end])
			flow.account(len(text))
			if !emit(Event{Type: "output", Data: text}) {
				break
			}
			carry = append(carry[:0], carry[end:]...)
		}
		if err != nil {
			break
		}
	}
	cancel()
	<-cleaned
	<-exited
	code := cmd.ProcessState.ExitCode()
	if cmd.ProcessState.Sys().(syscall.WaitStatus).Signaled() {
		code = 0
	}
	emit(Event{Type: "exit", ExitCode: code})
	return nil
}

func terminalModes(master *os.File) error {
	t, err := unix.IoctlGetTermios(int(master.Fd()), unix.TCGETS)
	if err != nil {
		return err
	}
	t.Iflag = unix.ICRNL | unix.IXON | unix.IXANY | unix.IMAXBEL | unix.BRKINT | unix.IUTF8
	t.Oflag = unix.OPOST | unix.ONLCR
	t.Cflag = unix.CREAD | unix.CS8 | unix.HUPCL | unix.B38400 | (unix.B38400 << unix.IBSHIFT)
	t.Lflag = unix.ICANON | unix.ISIG | unix.IEXTEN | unix.ECHO | unix.ECHOE | unix.ECHOK | unix.ECHOKE | unix.ECHOCTL
	for index := range t.Cc {
		t.Cc[index] = 0
	}
	for index, value := range map[int]uint8{unix.VEOF: 4, unix.VEOL: 255, unix.VEOL2: 255, unix.VERASE: 127, unix.VWERASE: 23, unix.VKILL: 21, unix.VREPRINT: 18, unix.VINTR: 3, unix.VQUIT: 28, unix.VSUSP: 26, unix.VSTART: 17, unix.VSTOP: 19, unix.VLNEXT: 22, unix.VDISCARD: 15, unix.VMIN: 1} {
		t.Cc[index] = value
	}
	t.Ispeed = unix.B38400
	t.Ospeed = unix.B38400
	if err = unix.IoctlSetTermios(int(master.Fd()), unix.TCSETS, t); err != nil {
		return fmt.Errorf("Configure terminal: %w", err)
	}
	return nil
}
