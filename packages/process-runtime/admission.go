package process

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"syscall"
)

// Start only a waiting helper until Core has recorded its process identity.
// Losing either pipe before admission closes the gate without running the shell.
func start(ctx context.Context, cmd *exec.Cmd, controls <-chan Control, emit func(Event) bool, forked func()) ([]Control, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	target, err := exec.LookPath(cmd.Path)
	if err != nil {
		return nil, err
	}
	binary, err := os.Executable()
	if err != nil {
		return nil, err
	}
	read, write, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer read.Close()
	defer write.Close()
	cmd.Path = binary
	cmd.Args = append([]string{binary, "--child", target}, cmd.Args[1:]...)
	cmd.ExtraFiles = []*os.File{read}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	read.Close()
	forked()
	accepted := false
	defer func() {
		if !accepted {
			write.Close()
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	identity := birth(cmd.Process.Pid)
	if identity == "" {
		return nil, errors.New("Cannot establish owned process identity")
	}
	if !emit(Event{Type: "started", PID: cmd.Process.Pid, Birth: identity}) {
		return nil, io.ErrClosedPipe
	}
	var queued []Control
	acknowledged := false
	for !acknowledged {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case control := <-controls:
			if control.Type == "admit" {
				acknowledged = true
			} else {
				queued = append(queued, control)
			}
		}
	}

	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if _, err = write.Write([]byte{1}); err != nil {
		return nil, err
	}
	accepted = true
	return queued, nil
}

// Child is the executable's private entry point before replacing itself with
// the requested shell. It never executes after a lost admission pipe.
func Child() error {
	gate := os.NewFile(3, "admission")
	var token [1]byte
	_, err := io.ReadFull(gate, token[:])
	gate.Close()
	if errors.Is(err, io.EOF) {
		return nil
	}
	if err != nil {
		return err
	}
	return syscall.Exec(os.Args[2], append([]string{os.Args[2]}, os.Args[3:]...), os.Environ())
}
