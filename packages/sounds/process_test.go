package sounds

import (
	"bufio"
	"encoding/json"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNativeCancellationAndWorkerDeathStopDecoding(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "sounds")
	build := exec.Command("go", "build", "-race", "-o", binary, "./cmd/sounds")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build native owner: %v: %s", err, output)
	}
	for _, mode := range []string{"cancel", "worker-kill"} {
		t.Run(mode, func(t *testing.T) {
			q := scope(t)
			f := obj(fixture(t).Get("rendered"))
			plan := call(t, q, "prepare-render", "sequence", "laugh", "catalog", f.Get("catalog"), "choices", []any{float64(0)}).Get("result")
			directory := t.TempDir()
			pidfile := filepath.Join(directory, "decoder-pid")
			script := fmt.Sprintf("#!/bin/sh\nprintf '%%s' \"$$\" > '%s'\nexec /bin/sleep 60\n", strings.ReplaceAll(pidfile, "'", "'\"'\"'"))
			mustTest(t, os.WriteFile(filepath.Join(directory, "ffmpeg"), []byte(script), 0700))
			worker := exec.Command(binary)
			worker.Env = append(os.Environ(), "PATH="+directory+":"+os.Getenv("PATH"))
			stdin, err := worker.StdinPipe()
			mustTest(t, err)
			stdout, err := worker.StdoutPipe()
			mustTest(t, err)
			mustTest(t, worker.Start())
			t.Cleanup(func() { _ = worker.Process.Kill(); _ = stdin.Close() })
			input := q.Copy().Merge(j.New("op", "render", "requestId", "cancel-this-render", "plan", plan))
			_, err = fmt.Fprintf(stdin, "%s\n", j.Encode(j.New("id", 1, "request", input)))
			mustTest(t, err)
			deadline := time.Now().Add(5 * time.Second)
			var pid int
			for time.Now().Before(deadline) {
				if data, e := os.ReadFile(pidfile); e == nil {
					pid, _ = strconv.Atoi(string(data))
					if pid > 0 {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			if pid == 0 {
				t.Fatal("decoder never started")
			}
			t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
			reader := bufio.NewReader(stdout)
			_, err = fmt.Fprintf(stdin, "%s\n", j.Encode(j.New("id", 3, "request", j.New("op", "duration", "value", "1s"))))
			mustTest(t, err)
			healthy := make(chan []byte, 1)
			go func() { line, _ := reader.ReadBytes('\n'); healthy <- line }()
			select {
			case line := <-healthy:
				value, err := j.Decode(line)
				mustTest(t, err)
				if obj(obj(obj(value).Get("reply")).Get("value")).Get("result") != float64(1000) {
					t.Fatal("independent request returned wrong result")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("blocked decoder prevented unrelated queries")
			}

			if mode == "cancel" {
				_, err = fmt.Fprintf(stdin, "%s\n", j.Encode(j.New("id", 2, "request", j.New("op", "cancel", "requestId", "cancel-this-render"))))
				mustTest(t, err)
				replies := make(chan error, 1)
				go func() {
					for range 2 {
						line, e := reader.ReadBytes('\n')
						if e != nil {
							replies <- e
							return
						}
						var envelope map[string]json.RawMessage
						if e = json.Unmarshal(line, &envelope); e != nil {
							replies <- e
							return
						}
					}
					replies <- nil
				}()
				select {
				case err := <-replies:
					mustTest(t, err)
				case <-time.After(5 * time.Second):
					t.Fatal("cancel waited for blocked decoder")
				}
				mustTest(t, stdin.Close())
				mustTest(t, worker.Wait())
			} else {
				mustTest(t, worker.Process.Kill())
				_ = worker.Wait()
			}
			deadline = time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				data, e := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
				if os.IsNotExist(e) {
					return
				}
				if e == nil {
					end := strings.LastIndex(string(data), ") ")
					if end >= 0 && strings.HasPrefix(string(data)[end+2:], "Z ") {
						return
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			t.Fatal("decoder survived canceled operation or killed native worker")
		})
	}
}
