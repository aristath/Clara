package core

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

// Public authentication stays in Core; the native executor keeps PTYs in the
// existing toolbox environment. This is a single live session, never a replay.
func newTerminalProxy(execution *url.URL) http.Handler {
	target := &url.URL{Scheme: "http", Host: "execution"}
	proxy := &httputil.ReverseProxy{Transport: socketTransport(execution.Path), Rewrite: func(p *httputil.ProxyRequest) {
		identity, _ := IdentityFrom(p.In)
		p.SetURL(target)
		p.Out.URL.Path = "/_clara/terminal"
		p.Out.URL.RawPath = ""
		query := url.Values{"user": {identity.AuthenticatedUserID}, "cols": {p.In.URL.Query().Get("cols")}, "rows": {p.In.URL.Query().Get("rows")}}
		p.Out.URL.RawQuery = query.Encode()
		p.Out.Header.Set(ProxyOwnerHeader, "1")
	}, ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
		authError(w, 503, "Terminal execution is temporarily unavailable")
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !websocket.IsWebSocketUpgrade(r) {
			authError(w, 404, "Not found")
			return
		}
		if r.Method != "GET" {
			rejectSocket(w, http.StatusMethodNotAllowed)
			return
		}
		proxy.ServeHTTP(upgradeResponse{w}, r)
	})
}

func nativeTerminalSocket(w http.ResponseWriter, r *http.Request, workspace func(context.Context, string) (process.Request, error)) {
	// Keep preparation under HTTP cancellation. Before upgrade there is no
	// client input queue that can hide a disconnect behind a slow source read.
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	request, prepareError := workspace(ctx, r.URL.Query().Get("user"))
	if ctx.Err() != nil {
		return
	}
	upgrade := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, Subprotocols: websocket.Subprotocols(r)}
	ws, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 * 1024)
	stop := context.AfterFunc(ctx, func() { ws.Close() })
	defer stop()
	controls := make(chan process.Control)
	var closing atomic.Bool
	go func() {
		defer cancel()
		reject := func() {
			closing.Store(true)
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "Invalid terminal message"), time.Now().Add(time.Second))
			_ = ws.SetReadDeadline(time.Now().Add(time.Second))
			for {
				if _, _, err := ws.ReadMessage(); err != nil {
					return
				}
			}
		}
		for {
			kind, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			var control process.Control
			if kind != websocket.TextMessage || !utf8.Valid(data) || json.Unmarshal(data, &control) != nil || !process.ValidTerminalControl(control) {
				reject()
				return
			}
			select {
			case controls <- control:
			case <-ctx.Done():
				return
			}
		}
	}()
	fail := func() {
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1011, "Unable to open subscription"), time.Now().Add(time.Second))
	}
	if closing.Load() {
		<-ctx.Done()
		return
	}
	if prepareError != nil || ctx.Err() != nil {
		if prepareError != nil {
			log.Printf("Terminal workspace unavailable for profile %s: %v", r.URL.Query().Get("user"), prepareError)
		}
		fail()
		return
	}
	binary, err := os.Executable()
	if err != nil {
		fail()
		return
	}
	worker := exec.Command(binary, "--terminal-worker")
	input, err := worker.StdinPipe()
	if err != nil {
		fail()
		return
	}
	defer input.Close()
	output, err := worker.StdoutPipe()
	if err != nil {
		fail()
		return
	}
	defer output.Close()
	worker.Stderr = os.Stderr
	if err := worker.Start(); err != nil {
		fail()
		return
	}
	stopWorker := context.AfterFunc(ctx, func() { input.Close() })
	defer stopWorker()
	var writing sync.Mutex
	encoder := json.NewEncoder(input)
	send := func(value any) error { writing.Lock(); defer writing.Unlock(); return encoder.Encode(value) }
	var pid int
	var birth string
	complete := false
	defer func() {
		input.Close()
		output.Close()
		_ = worker.Wait()
		if !complete && pid > 0 && birth != "" {
			if err := process.Cleanup(pid, birth); err != nil {
				log.Printf("Terminal cleanup needs repair: %v", err)
			}
		}
	}()
	request.Terminal, request.Cols, request.Rows = true, r.URL.Query().Get("cols"), r.URL.Query().Get("rows")
	if err := send(request); err != nil {
		fail()
		return
	}
	go func() {
		defer cancel()
		for {
			select {
			case <-ctx.Done():
				return
			case control := <-controls:
				if send(control) != nil {
					return
				}
			}
		}
	}()
	decoder := json.NewDecoder(output)
	for {
		var event process.Event
		if err := decoder.Decode(&event); err != nil {
			if closing.Load() {
				<-ctx.Done()
				return
			}
			if ctx.Err() == nil {
				fail()
			}
			return
		}
		switch event.Type {
		case "started":
			pid, birth = event.PID, event.Birth
			if closing.Load() {
				input.Close()
				<-ctx.Done()
				return
			}
			if ctx.Err() != nil {
				return
			}
			if send(process.Control{Type: "admit"}) != nil {
				fail()
				return
			}
		case "output":
			if closing.Load() {
				continue
			}
			if ws.WriteMessage(websocket.TextMessage, j.Encode(j.New("type", "output", "data", event.Data))) != nil {
				return
			}
		case "invalid":
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "Invalid terminal message"), time.Now().Add(time.Second))
			return
		case "exit":
			complete = true
			if closing.Load() {
				<-ctx.Done()
				return
			}
			_ = ws.WriteMessage(websocket.TextMessage, j.Encode(j.New("type", "exit", "exitCode", event.ExitCode)))
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "Shell exited"), time.Now().Add(time.Second))
			return
		}
	}
}
