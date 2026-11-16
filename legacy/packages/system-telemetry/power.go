package telemetry

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"

	j "github.com/aristath/go-storage/jsonvalue"
)

var powerSockets = []string{"/run/host/run/clara-gpu-power/control.sock", "/run/clara-gpu-power/control.sock"}

// The host protocol uses an inactivity timeout, including fragmented replies.
type idleReader struct{ net.Conn }

func (r idleReader) Read(b []byte) (int, error) {
	r.SetReadDeadline(time.Now().Add(4 * time.Second))
	return r.Conn.Read(b)
}

func requestPower(ctx context.Context, path, action string) (*j.Object, error) {
	conn, err := (&net.Dialer{Timeout: 4 * time.Second}).DialContext(ctx, "unix", path)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	conn.SetDeadline(time.Now().Add(4 * time.Second))
	data, _ := json.Marshal(map[string]string{"action": action})
	if _, err = conn.Write(append(data, '\n')); err != nil {
		return nil, err
	}
	line, err := bufio.NewReader(io.LimitReader(idleReader{conn}, 4096*4+1)).ReadBytes('\n')
	if err != nil {
		if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
			return nil, errors.New("GPU power control timed out")
		}
		return nil, errors.New("Incomplete GPU power response")
	}
	if len(utf16.Encode([]rune(string(line)))) > 4096 {
		return nil, errors.New("Invalid GPU power response")
	}
	value, err := j.Decode(bytes.TrimSpace(line))
	if err != nil {
		return nil, err
	}
	power := object(value)
	if power == nil {
		return nil, errors.New("Invalid GPU power status")
	}
	if power.Has("error") {
		return nil, errors.New("GPU power control failed")
	}
	id, _ := power.Get("gpuId").(string)
	watts := number(power.Get("powerLimitWatts"))
	normal, turbo := number(power.Get("normalPowerLimitWatts")), number(power.Get("turboPowerLimitWatts"))
	if len(id) != 12 || id[:5] != "0000:" || !pciRE.MatchString(id) || watts == nil || *watts <= 0 || normal == nil || *normal != 275 || turbo == nil || *turbo != 350 {
		return nil, errors.New("Invalid GPU power status")
	}
	power.Set("powerLimitWatts", *watts)
	power.Set("normalPowerLimitWatts", *normal)
	power.Set("turboPowerLimitWatts", *turbo)
	if action == "normal" && *watts != *normal || action == "turbo" && *watts != *turbo {
		return nil, errors.New("GPU power limit was not applied")
	}
	return power, nil
}
func Power(ctx context.Context, paths []string, action string) (*j.Object, error) {
	if action != "status" && action != "normal" && action != "turbo" {
		return nil, errors.New("Invalid GPU power action")
	}
	for _, path := range paths {
		power, err := requestPower(ctx, path, action)
		if err == nil {
			return power, nil
		}
		if !errors.Is(err, syscall.ENOENT) && !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
	}
	return nil, errors.New("GPU power control is unavailable")
}

type limitedOutput struct{ bytes.Buffer }

func (w *limitedOutput) Write(b []byte) (int, error) {
	if len(b) > 64*1024-w.Len() {
		return 0, errors.New("Probe output exceeds 64 KiB")
	}
	return w.Buffer.Write(b)
}
func (e *Engine) command(name string, args ...string) ([]byte, error) {
	return source(e, "command:"+name+"\x00"+strings.Join(args, "\x00"), 2*time.Second, func() ([]byte, error) {
		ctx, cancel := context.WithTimeout(e.ctx, 1500*time.Millisecond)
		defer cancel()
		cmd := exec.CommandContext(ctx, name, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
		cmd.WaitDelay = 1500 * time.Millisecond
		var output, diagnostic limitedOutput
		cmd.Stdout = &output
		cmd.Stderr = &diagnostic
		if err := cmd.Run(); err != nil {
			return nil, err
		}
		return output.Bytes(), nil

	})
}
