package mcpclient

import (
	"context"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// IOTransport exposes the frame-size option that CommandTransport does not.
// Clara already checks image sizes when publishing them; do not impose the
// SDK's smaller default limit on all MCP responses.
type commandTransport struct{ command *exec.Cmd }

func (t commandTransport) Connect(ctx context.Context) (mcp.Connection, error) {
	stdout, output, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdin, err := t.command.StdinPipe()
	if err != nil {
		_ = stdout.Close()
		_ = output.Close()
		return nil, err
	}
	t.command.Stdout = output
	if err = t.command.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = output.Close()
		return nil, err
	}
	_ = output.Close()
	process := &commandInput{WriteCloser: stdin, command: t.command, done: make(chan struct{})}
	go func() { process.err = t.command.Wait(); close(process.done) }()
	connection, err := (&mcp.IOTransport{Reader: stdout, Writer: process, MaxLineLength: -1}).Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &observedConnection{Connection: connection, pending: map[jsonrpc.ID]*resultSlot{}}, nil
}

type commandInput struct {
	io.WriteCloser
	command *exec.Cmd
	done    chan struct{}
	once    sync.Once
	err     error
}

func (p *commandInput) Close() error {
	p.once.Do(func() {
		_ = p.WriteCloser.Close()
		wait := func() bool {
			timer := time.NewTimer(2 * time.Second)
			defer timer.Stop()
			select {
			case <-p.done:
				return true
			case <-timer.C:
				return false
			}
		}
		if wait() {
			return
		}
		_ = p.command.Process.Signal(syscall.SIGTERM)
		if wait() {
			return
		}
		_ = p.command.Process.Kill()
		<-p.done
	})
	return p.err
}
