package core

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

// Only the test binary exposes this process role. Both sides use the actual
// native session/proxy code, and their independent OS processes can be killed.
func TestTerminalProcessHost(t *testing.T) {
	if len(os.Args) < 3 || os.Args[len(os.Args)-3] != "--terminal-host" {
		t.Skip("disposable native terminal host")
	}
	mode, root := os.Args[len(os.Args)-2], os.Args[len(os.Args)-1]
	if _, err := exec.LookPath("node"); err == nil {
		t.Fatal("Fixture application can still execute Node")
	}
	var listener net.Listener
	var handler http.Handler
	var err error
	if mode == "execution" {
		listener, err = ListenOwnerSocket(filepath.Join(root, "execution.sock"))
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			nativeTerminalSocket(w, r, func(context.Context, string) (process.Request, error) { return process.PrepareTerminal(root) })
		})
	} else {
		listener, err = net.Listen("tcp", "127.0.0.1:0")
		proxy := newTerminalProxy(&url.URL{Scheme: "unix", Path: filepath.Join(root, "execution.sock")})
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			proxy.ServeHTTP(w, withIdentity(r, Identity{UserID: "user-1", AuthenticatedUserID: "user-1"}))
		})
	}
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	server := NewServer("", handler)
	defer server.Close()
	go server.Serve(listener)
	fmt.Println("TERMINAL_HOST " + listener.Addr().String())
	io.Copy(io.Discard, os.Stdin)
}

func TestTerminalProcessLossCleansOwnedShellsWithoutNodeOrReplay(t *testing.T) {
	programs := t.TempDir()
	entries, err := os.ReadDir("/usr/bin")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() == "node" || entry.Name() == "nodejs" {
			continue
		}
		if err := os.Symlink(filepath.Join("/usr/bin", entry.Name()), filepath.Join(programs, entry.Name())); err != nil {
			t.Fatal(err)
		}
	}
	for _, lost := range []string{"disconnect", "proxy", "execution", "worker"} {
		t.Run(lost, func(t *testing.T) {
			root := t.TempDir()
			binary, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			start := func(mode string) (*exec.Cmd, string) {
				t.Helper()
				command := exec.Command(binary, "-test.run=^TestTerminalProcessHost$", "--", "--terminal-host", mode, root)
				command.Env = []string{"HOME=" + root, "PATH=" + programs}
				input, err := command.StdinPipe()
				if err != nil {
					t.Fatal(err)
				}
				output, err := command.StdoutPipe()
				if err != nil {
					t.Fatal(err)
				}
				command.Stderr = os.Stderr
				if err := command.Start(); err != nil {
					t.Fatal(err)
				}
				done := make(chan error, 1)
				go func() { done <- command.Wait() }()
				t.Cleanup(func() {
					input.Close()
					select {
					case <-done:
					case <-time.After(3 * time.Second):
						command.Process.Kill()
						<-done
						t.Error("Native fixture did not close")
					}
				})
				line, err := bufio.NewReader(output).ReadString('\n')
				if err != nil || !strings.HasPrefix(line, "TERMINAL_HOST ") {
					t.Fatal(line, err)
				}
				return command, strings.TrimSpace(strings.TrimPrefix(line, "TERMINAL_HOST "))
			}
			execution, _ := start("execution")
			proxy, address := start("proxy")
			ws, _, err := websocket.DefaultDialer.Dial("ws://"+address+"/api/terminal/ws?cols=83&rows=29", nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { ws.Close() })
			counter := filepath.Join(root, "counter")
			pidfile := filepath.Join(root, "shell.pid")
			// The child ignores graceful signals; cancellation must finish the owned
			// session instead of merely dropping its browser or parent process.
			command := fmt.Sprintf("printf x >> '%s'; printf '%%s' \"$$\" > '%s'; trap '' HUP TERM; while :; do /bin/sleep 1; done\n", counter, pidfile)
			if err := ws.WriteJSON(map[string]any{"type": "input", "data": command}); err != nil {
				t.Fatal(err)
			}
			var diagnostic strings.Builder
			var diagnosticMu sync.Mutex
			go func() {
				for {
					_, data, err := ws.ReadMessage()
					diagnosticMu.Lock()
					if len(data) > 0 {
						diagnostic.Write(data)
					}
					if err != nil {
						fmt.Fprint(&diagnostic, err)
					}
					diagnosticMu.Unlock()
					if err != nil {
						return
					}
				}
			}()
			var pid int
			deadline := time.Now().Add(3 * time.Second)
			for pid == 0 {
				data, _ := os.ReadFile(pidfile)
				pid, _ = strconv.Atoi(string(data))
				if time.Now().After(deadline) {
					diagnosticMu.Lock()
					detail := diagnostic.String()
					diagnosticMu.Unlock()
					t.Fatal("Shell did not start", detail)
				}
				time.Sleep(time.Millisecond)
			}
			identity := storage.WriterIdentity(pid)
			t.Cleanup(func() {
				if !storage.WriterExited(identity) {
					func() { _, birth, _ := strings.Cut(identity, ":"); _ = process.Cleanup(pid, birth) }()
				}
			})
			target := proxy.Process
			if lost == "execution" {
				target = execution.Process
			}
			if lost == "worker" {
				var worker int
				entries, _ := os.ReadDir("/proc")
				for _, entry := range entries {
					stat, _ := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
					end := strings.LastIndex(string(stat), ") ")
					if end < 0 {
						continue
					}
					fields := strings.Fields(string(stat)[end+2:])
					if len(fields) < 2 || fields[1] != strconv.Itoa(execution.Process.Pid) {
						continue
					}
					args, _ := os.ReadFile(filepath.Join("/proc", entry.Name(), "cmdline"))
					if string(args) == binary+"\x00--terminal-worker\x00" {
						worker, _ = strconv.Atoi(entry.Name())
					}
				}
				if worker == 0 {
					t.Fatal("Original native terminal worker unavailable")
				}
				target, err = os.FindProcess(worker)
				if err != nil {
					t.Fatal(err)
				}
			}
			if lost == "disconnect" {
				ws.Close()
			} else if err := target.Kill(); err != nil {
				t.Fatal(err)
			}
			deadline = time.Now().Add(3 * time.Second)
			for !storage.WriterExited(identity) {
				if time.Now().After(deadline) {
					t.Fatal("Owned shell survived " + lost + " loss")
				}
				time.Sleep(time.Millisecond)
			}
			data, err := os.ReadFile(counter)
			if err != nil || string(data) != "x" {
				t.Fatal("Interrupted input was replayed", string(data), err)
			}
		})
	}
}

func TestTerminalNativeAcknowledgementsBoundOutputAndResumeTheOriginalSession(t *testing.T) {
	for _, pasted := range []bool{false, true} {
		t.Run(fmt.Sprintf("pasted-input=%t", pasted), func(t *testing.T) {
			root := t.TempDir()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				nativeTerminalSocket(w, r, func(context.Context, string) (process.Request, error) { return process.PrepareTerminal(root) })
			}))
			defer server.Close()
			ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer ws.Close()
			frames := make(chan *j.Object, 1)
			done := make(chan struct{})
			defer close(done)
			go func() {
				defer close(frames)
				for {
					_, data, err := ws.ReadMessage()
					if err != nil {
						return
					}
					value, err := j.Decode(data)
					if err != nil {
						return
					}
					select {
					case frames <- obj(value):
					case <-done:
						return
					}
				}
			}()
			ending := `print("FLOW_FINISHED",flush=True)`
			marker := "FLOW_FINISHED\r\n"
			if pasted {
				ending = `data=sys.stdin.buffer.read(256*1024);print("INPUT_DONE:"+str(len(data)),flush=True)`
				marker = "INPUT_DONE:262144\r\n"
			}
			command := `stty -echo -icanon; python3 -c 'import sys;sys.stdout.write("x"*(1024*1024));sys.stdout.flush();` + ending + "'; exit\n"
			if err := ws.WriteJSON(map[string]any{"type": "input", "data": command}); err != nil {
				t.Fatal(err)
			}
			var output strings.Builder
			deadline := time.After(3 * time.Second)
			for {
				select {
				case frame := <-frames:
					if frame == nil {
						t.Fatal("Native terminal closed before output")
					}
					text, _ := frame.Get("data").(string)
					output.WriteString(text)
					if strings.Contains(output.String(), marker) {
						t.Fatal("Output passed its unacknowledged window")
					}
				case <-time.After(200 * time.Millisecond):
					// A quiet shell startup is not a saturated output window.
					if output.Len() >= 128*1024 {
						goto stalled
					}
				case <-deadline:
					t.Fatal("Native terminal did not fill its output window")
				}
			}
		stalled:
			count := output.Len()
			if count < 128*1024 || count > 160*1024 {
				t.Fatal("Unexpected outstanding output", count)
			}
			// Input is blocked while the foreground process waits for its output to
			// drain. Acknowledgements must still reach the original PTY independently.
			if pasted {
				for range 32 {
					if err := ws.WriteJSON(map[string]any{"type": "input", "data": strings.Repeat("a", 8192)}); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := ws.WriteJSON(map[string]any{"type": "ack", "bytes": count}); err != nil {
				t.Fatal(err)
			}
			for {
				select {
				case frame := <-frames:
					if frame == nil {
						t.Fatal("Original terminal did not resume")
					}
					text, _ := frame.Get("data").(string)
					output.WriteString(text)
					if strings.Contains(output.String(), marker) {
						if !strings.Contains(output.String(), strings.Repeat("x", 1024*1024)+marker) {
							t.Fatal("Terminal output was lost or reordered")
						}
						return
					}
					if len(text) > 0 {
						if err := ws.WriteJSON(map[string]any{"type": "ack", "bytes": len(text)}); err != nil {
							t.Fatal(err)
						}
					}
				case <-deadline:
					t.Fatal("Acknowledged output did not resume")
				}
			}
		})
	}
}

func TestTerminalRejectsInvalidControlsWithItsPolicyClose(t *testing.T) {
	for _, control := range []map[string]any{{"type": "connect"}, {"type": "input", "data": false}, {"type": "ack", "bytes": -1}} {
		t.Run(fmt.Sprint(control), func(t *testing.T) {
			root := t.TempDir()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				nativeTerminalSocket(w, r, func(context.Context, string) (process.Request, error) { return process.PrepareTerminal(root) })
			}))
			defer server.Close()
			ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer ws.Close()
			for range 16 {
				if ws.WriteJSON(control) != nil {
					break
				}
			}
			ws.SetReadDeadline(time.Now().Add(3 * time.Second))
			for {
				_, _, err := ws.ReadMessage()
				if err != nil {
					if !websocket.IsCloseError(err, 1008) {
						t.Fatal("Invalid control lost its policy close", err)
					}
					break
				}
			}
		})
	}
}

func TestTerminalUpgradeRejectsNonGETBeforeOpeningNativeTransport(t *testing.T) {
	proxy := newTerminalProxy(&url.URL{Scheme: "unix", Path: filepath.Join(t.TempDir(), "absent.sock")})
	r := httptest.NewRequest("POST", "/api/terminal/ws", nil)
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "websocket")
	w := httptest.NewRecorder()
	proxy.ServeHTTP(w, r)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatal("Invalid upgrade reached native transport", w.Code, w.Body.String())
	}
}
