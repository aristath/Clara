package core

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
)

const OwnerSocketName = "core.sock"

type ownerTransportKey struct{}
type ownerProcessKey struct{}
type ownerParentKey struct{}

// OwnerProcess comes from the Unix peer's host PID/start identity, never from
// request JSON or a container-local PID. An unavailable identity grants no lease.
func OwnerProcess(r *http.Request) string {
	if r.Header.Get(ProxyOwnerHeader) != "1" {
		return ""
	}
	identity, _ := r.Context().Value(ownerProcessKey{}).(string)
	return identity
}

func ownerConnection(ctx context.Context, conn net.Conn) context.Context {
	if conn.LocalAddr().Network() == "unix" {
		ctx = context.WithValue(ctx, ownerTransportKey{}, true)
		if peer, ok := conn.(*net.UnixConn); ok {
			if raw, err := peer.SyscallConn(); err == nil {
				var identity string
				_ = raw.Control(func(fd uintptr) {
					if credentials, err := syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED); err == nil {
						identity = storage.WriterIdentity(int(credentials.Pid))
					}
				})
				if strings.Contains(identity, ":") {
					ctx = context.WithValue(ctx, ownerProcessKey{}, identity)
				}
			}
		}
	}
	return ctx
}
func socketTransport(path string) *http.Transport {
	return &http.Transport{DisableKeepAlives: true, DisableCompression: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		conn, err := (&net.Dialer{}).DialContext(ctx, "unix", path)
		if err != nil {
			return nil, err
		}
		if parent, guarded := ctx.Value(ownerParentKey{}).(int); guarded {
			// A launcher controls only its own Core. A competing application may
			// own this pathname after a failed start or an unexpected role exit.
			peer, _ := conn.(*net.UnixConn).SyscallConn()
			pid := 0
			if peer != nil {
				_ = peer.Control(func(fd uintptr) {
					if credentials, failure := syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED); failure == nil {
						pid = int(credentials.Pid)
					}
				})
			}
			stat, failure := storage.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
			end := strings.LastIndexByte(string(stat), ')')
			parts := strings.Fields(string(stat)[end+1:])
			if failure != nil || len(parts) < 2 || parts[1] != strconv.Itoa(parent) {
				conn.Close()
				return nil, errors.New("Application socket belongs to another supervisor")
			}
		}
		return conn, nil
	}}
}

// ListenOwnerSocket never removes an active socket or an unrelated file. A dead
// predecessor's socket is removed only after confirming the same inode remains.
func ListenOwnerSocket(path string) (net.Listener, error) {
	if info, err := storage.Lstat(path); err == nil {
		if info.Mode()&fs.ModeSocket == 0 {
			return nil, fmt.Errorf("private socket path contains another file: %s", path)
		}
		conn, dialErr := net.DialTimeout("unix", path, time.Second)
		if dialErr == nil {
			conn.Close()
			return nil, fmt.Errorf("private socket is already active: %s", path)
		}
		if !errors.Is(dialErr, syscall.ECONNREFUSED) && !errors.Is(dialErr, os.ErrNotExist) {
			return nil, dialErr
		}
		current, err := storage.Lstat(path)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		} else {
			if !os.SameFile(info, current) {
				return nil, fmt.Errorf("private socket changed while recovering: %s", path)
			}
			if err := storage.Remove(path); err != nil {
				return nil, err
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := storage.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(false)
	info, err := storage.Lstat(path)
	if err == nil {
		err = storage.Chmod(path, 0600)
	}
	if err != nil {
		listener.Close()
		if info != nil {
			_ = storage.Remove(path)
		}
		return nil, err
	}
	return &ownerSocket{UnixListener: listener, path: path, info: info}, nil
}

type ownerSocket struct {
	*net.UnixListener
	path string
	info fs.FileInfo
}

func (l *ownerSocket) Close() error {
	err := l.UnixListener.Close()
	if current, e := storage.Lstat(l.path); e == nil && os.SameFile(l.info, current) {
		_ = storage.Remove(l.path)
	}
	return err
}
