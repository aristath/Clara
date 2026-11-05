package core

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func startHost(t *testing.T, handler http.Handler) (*Server, string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := NewServer(l.Addr().String(), handler)
	go func() {
		if err := s.Serve(l); err != nil && err != http.ErrServerClosed {
			t.Error(err)
		}
	}()
	t.Cleanup(func() { _ = s.Close() })
	return s, "http://" + l.Addr().String()
}

func TestStreamsFlushBeforeCompletionAndDisconnectDetaches(t *testing.T) {
	release := make(chan struct{})
	detached := make(chan struct{})
	var once sync.Once
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = io.WriteString(w, "first\n")
		w.(http.Flusher).Flush()
		select {
		case <-release:
			_, _ = io.WriteString(w, "finished\n")
		case <-r.Context().Done():
			close(detached)
		}
	}))
	t.Cleanup(backend.Close)
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	_, base := startHost(t, legacy(t, backend, credential(t)))
	client := &http.Client{Timeout: 3 * time.Second}
	response, err := client.Get(base + "/api/runs/saved/stream")
	if err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(response.Body)
	first, err := reader.ReadString('\n')
	if err != nil || first != "first\n" {
		t.Fatal("stream buffered until completion", first, err)
	}
	_ = response.Body.Close()
	select {
	case <-detached:
	case <-time.After(3 * time.Second):
		t.Fatal("viewer disconnect did not detach upstream")
	}
}

func TestShutdownClosesEveryUpgradeWithoutStoppingLegacy(t *testing.T) {
	for _, path := range []string{"/api/live/ws", "/api/terminal/ws", "/api/desktop/ws"} {
		t.Run(path, func(t *testing.T) {
			closed := make(chan struct{})
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/health" {
					_, _ = io.WriteString(w, "legacy still alive")
					return
				}
				conn, rw, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				defer close(closed)
				_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
				_ = rw.Flush()
				_, _ = io.Copy(conn, conn)
			}))
			t.Cleanup(backend.Close)
			host, base := startHost(t, legacy(t, backend, credential(t)))
			r, _ := http.NewRequest("GET", base+path, nil)
			r.Header.Set("Connection", "Upgrade")
			r.Header.Set("Upgrade", "websocket")
			requestCtx, requestCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer requestCancel()
			r = r.WithContext(requestCtx)
			client := &http.Client{}
			response, err := client.Do(r)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = response.Body.Close() })
			if response.StatusCode != 101 {
				t.Fatal(response.Status)
			}
			tunnel := response.Body.(io.ReadWriteCloser)
			_, _ = io.WriteString(tunnel, "exact tunnel bytes")
			buffer := make([]byte, len("exact tunnel bytes"))
			if _, err := io.ReadFull(tunnel, buffer); err != nil || string(buffer) != "exact tunnel bytes" {
				t.Fatal("upgrade bytes changed", string(buffer), err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			if err := host.Shutdown(ctx); err != nil {
				t.Fatal(err)
			}
			ended := make(chan error, 1)
			go func() { _, err := tunnel.Read(buffer); ended <- err }()
			select {
			case err := <-ended:
				if err == nil {
					t.Fatal("Go shutdown left client tunnel open")
				}
			case <-time.After(time.Second):
				t.Fatal("Go shutdown did not close the client before its own deadline")
			}
			select {
			case <-closed:
			case <-time.After(3 * time.Second):
				t.Fatal("Go shutdown left upstream tunnel open")
			}
			response, err = client.Get(backend.URL + "/api/health")
			if err != nil {
				t.Fatal("Go shutdown stopped the legacy owner", err)
			}
			body, _ := io.ReadAll(response.Body)
			_ = response.Body.Close()
			if !strings.Contains(string(body), "still alive") {
				t.Fatal(string(body))
			}
		})
	}
}

func TestShutdownStopsAdmissionAndDrainsAcceptedHTTP(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	host, base := startHost(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(w, "accepted response retained")
	}))
	finished := make(chan string, 1)
	go func() {
		response, err := http.Get(base + "/accepted")
		if err != nil {
			finished <- err.Error()
			return
		}
		defer response.Body.Close()
		body, _ := io.ReadAll(response.Body)
		finished <- string(body)
	}()
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	drained := make(chan error, 1)
	go func() { drained <- host.Shutdown(ctx) }()
	for {
		host.mu.Lock()
		closing := host.closing
		host.mu.Unlock()
		if closing {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("shutdown did not close admission")
		case <-time.After(time.Millisecond):
		}
	}
	result := httptest.NewRecorder()
	host.serve(result, httptest.NewRequest("GET", "/new", nil))
	if result.Code != 503 {
		t.Fatal("new work admitted during shutdown", result.Code)
	}
	select {
	case err := <-drained:
		t.Fatal("shutdown returned before accepted response", err)
	default:
	}
	once.Do(func() { close(release) })
	if body := <-finished; body != "accepted response retained" {
		t.Fatal("accepted response lost", body)
	}
	if err := <-drained; err != nil {
		t.Fatal(err)
	}
}
