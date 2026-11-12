package core

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
)

func TestNativeLauncherPreservesAnExistingApplicationOrRetainedExecutor(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	root := filepath.Join(home, ".clara")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	claim, err := storage.TryLockDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := runApplication(false); err == nil {
		t.Fatal("Launcher entered an already owned application")
	}
	claim.Close()
	listener, err := net.Listen("unix", filepath.Join(root, ExecutionSocketName))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := runApplication(false); err == nil {
		t.Fatal("Launcher tried to replace an existing retained executor")
	}
}

func TestNativeLauncherRecoversCoreDuringDrainAndPreservesExecutor(t *testing.T) {
	for _, watch := range []bool{false, true} {
		t.Run(strconv.FormatBool(watch), func(t *testing.T) {
			directory := t.TempDir()
			executable := filepath.Join(directory, "controlled-application")
			// The role children have no dependency on Node or any application service.
			script := `#!/bin/sh
cd "$(dirname "$0")"
role=core
if [ "$1" = --execution-provider ]; then role=execution; fi
printf '%s\n' "$$" >> "$role.starts"
trap 'printf "%s\n" "$role" >> stops; exit 0' TERM INT
while :; do /usr/bin/sleep 0.01; done
`
			if err := os.WriteFile(executable, []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			draining, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			var enter, finish sync.Once
			releaseDrain := func() { finish.Do(func() { close(release) }) }
			go func() {
				done <- superviseApplication(ctx, executable, watch, func() error {
					enter.Do(func() { close(draining) })
					<-release
					return nil
				})
			}()
			t.Cleanup(func() {
				cancel()
				releaseDrain()
				select {
				case err := <-done:
					if err != nil {
						t.Error(err)
					}
				case <-time.After(5 * time.Second):
					t.Error("Native supervisor did not finish its controlled shutdown")
				}
			})
			wait := func(reason string, ready func() bool) {
				t.Helper()
				deadline := time.Now().Add(7 * time.Second)
				for !ready() {
					if time.Now().After(deadline) {
						t.Fatal(reason)
					}
					time.Sleep(time.Millisecond)
				}
			}
			starts := func(role string) []string {
				data, _ := os.ReadFile(filepath.Join(directory, role+".starts"))
				return strings.Fields(string(data))
			}
			wait("Native roles did not start", func() bool { return len(starts("core")) == 1 && len(starts("execution")) == 1 })
			executor := starts("execution")[0]
			if watch {
				stamp := time.Now().Add(time.Second)
				if err := os.Chtimes(executable, stamp, stamp); err != nil {
					t.Fatal(err)
				}
				wait("Binary update did not replace Core", func() bool { return len(starts("core")) == 2 })
				if got := starts("execution"); len(got) != 1 || got[0] != executor {
					t.Fatal("Core update replaced the retained executor", got)
				}
			}
			cancel()
			select {
			case <-draining:
			case <-time.After(time.Second):
				t.Fatal("Signal did not begin native drain")
			}
			original := starts("core")
			pid, err := strconv.Atoi(original[len(original)-1])
			if err != nil {
				t.Fatal(err)
			}
			if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
				t.Fatal(err)
			}
			wait("Core was not recovered while accepted work drained", func() bool { return len(starts("core")) == len(original)+1 })
			if got := starts("execution"); len(got) != 1 || got[0] != executor {
				t.Fatal("Drain recovery replaced the retained executor", got)
			}
			if data, _ := os.ReadFile(filepath.Join(directory, "stops")); strings.Contains(string(data), "execution") {
				t.Fatal("Executor stopped before accepted work drained")
			}
			releaseDrain()
			wait("Native roles did not stop", func() bool {
				data, _ := os.ReadFile(filepath.Join(directory, "stops"))
				return strings.HasSuffix(string(data), "core\nexecution\n")
			})
		})
	}
}
