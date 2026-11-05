package main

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
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	corehost "github.com/aristath/Clara/packages/core"
)

func coreURL(raw string) *url.URL { u, _ := url.Parse(raw); return u }

func TestPagesWithoutCore(t *testing.T) {
	backend := httptest.NewServer(http.NotFoundHandler())
	backend.Close()
	handler := newHandler(coreURL(backend.URL), os.DirFS("web"), os.DirFS("templates"), "")
	for _, path := range []string{"/chat", "/calendar", "/todos", "/overview", "/profile", "/playbooks", "/runs", "/desktop", "/files", "/media", "/memory", "/skills", "/settings", "/connect", "/diagnostics", "/more", "/vendor/alpine.min.js"} {
		t.Run(path, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest("GET", path, nil))
			if response.Code != 200 {
				t.Fatalf("%s: %d %s", path, response.Code, response.Body.String())
			}
			if response.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("development files must not be cached")
			}
		})
	}
	for path, want := range map[string]int{"/": 302, "/unknown": 404, "/config.json": 404, "/api/auth/status": 503} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("GET", path, nil))
		if response.Code != want {
			t.Errorf("%s: got %d, want %d", path, response.Code, want)
		}
	}
}

func TestNotificationWorkerAndExistingConversationLinks(t *testing.T) {
	assets := fstest.MapFS{"generated/firebase-messaging-sw.min.js": {Data: []byte("self.workerReady = true")}}
	handler := newHandler(coreURL("http://127.0.0.1:1"), assets, os.DirFS("templates"), "")
	worker := httptest.NewRecorder()
	handler.ServeHTTP(worker, httptest.NewRequest("GET", "/generated/firebase-messaging-sw.min.js", nil))
	if worker.Code != 200 || worker.Header().Get("Service-Worker-Allowed") != "/" || worker.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("worker scope or response unavailable: %d %v", worker.Code, worker.Header())
	}
	link := httptest.NewRecorder()
	handler.ServeHTTP(link, httptest.NewRequest("GET", "/app/chat?session=system_notifications", nil))
	if link.Code != http.StatusFound || link.Header().Get("Location") != "/chat?session=system_notifications" {
		t.Fatalf("notification conversation link lost: %d %v", link.Code, link.Header())
	}
}

func TestLegacyNavigationKeepsDestinationsAndQueries(t *testing.T) {
	handler := newHandler(coreURL("http://127.0.0.1:1"), os.DirFS("web"), os.DirFS("templates"), "")
	for source, target := range map[string]string{
		"/sessions": "/chat", "/archive?session=saved": "/chat?session=saved", "/artifacts?kind=image": "/media?kind=image",
		"/app": "/chat", "/app/": "/chat", "/app/calendar": "/calendar", "/app/todos?filter=active": "/todos?filter=active",
		"/app/files?path=notes%2F%CE%B1.txt": "/files?path=notes%2F%CE%B1.txt", "/app/artifacts": "/media", "/app/missing-route": "/overview",
	} {
		t.Run(source, func(t *testing.T) {
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest("GET", source, nil))
			if response.Code != http.StatusFound || response.Header().Get("Location") != target {
				t.Fatalf("got %d %q, want %q", response.Code, response.Header().Get("Location"), target)
			}
		})
	}
	for _, source := range []string{"/config.json", "/app/config.json", "/app/assets/missing.js"} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("GET", source, nil))
		if response.Code != http.StatusNotFound {
			t.Fatalf("missing asset %s became a page: %d", source, response.Code)
		}
	}
}

func TestTemplateEditsAndRecovery(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "pages"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("layout.html", `<main>{{template "content" .}}</main>`)
	if err := os.Mkdir(filepath.Join(dir, "components"), 0700); err != nil {
		t.Fatal(err)
	}
	write("components/composer.html", `{{define "composer"}}{{end}}`)
	write("pages/chat.html", `{{define "content"}}First{{end}}`)
	handler := newHandler(coreURL("http://127.0.0.1:1"), os.DirFS("web"), os.DirFS(dir), "")
	check := func(want string, code int) {
		t.Helper()
		r := httptest.NewRecorder()
		handler.ServeHTTP(r, httptest.NewRequest("GET", "/chat", nil))
		if r.Code != code || !strings.Contains(r.Body.String(), want) {
			t.Fatalf("got %d %s", r.Code, r.Body.String())
		}
	}
	check("First", 200)
	write("pages/chat.html", `{{define "content"}}Changed{{end}}`)
	check("Changed", 200)
	write("pages/chat.html", `{{define`)
	check("could not be loaded", 503)
	write("pages/chat.html", `{{define "content"}}Recovered{{end}}`)
	check("Recovered", 200)
}

func TestProxyPreservesRequestAndResponse(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Host != "localhost:3001" || r.Header.Get("Origin") != "http://localhost:3001" || r.Header.Get("Cookie") != "session=example" || string(body) != "payload" || r.URL.RequestURI() != "/api/test?q=yes" || r.Method != "POST" {
			t.Errorf("request changed: %s %s host=%s origin=%s body=%s", r.Method, r.URL, r.Host, r.Header.Get("Origin"), body)
		}
		http.SetCookie(w, &http.Cookie{Name: "session", Value: "renewed", Path: "/"})
		w.WriteHeader(201)
		_, _ = io.WriteString(w, "saved")
	}))
	defer backend.Close()
	handler := newHandler(coreURL(backend.URL), os.DirFS("web"), os.DirFS("templates"), "")
	request := httptest.NewRequest("POST", "http://localhost:3001/api/test?q=yes", strings.NewReader("payload"))
	request.Header.Set("Origin", "http://localhost:3001")
	request.Header.Set("Cookie", "session=example")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != 201 || response.Body.String() != "saved" || !strings.Contains(response.Header().Get("Set-Cookie"), "session=renewed") {
		t.Fatalf("response changed: %v %s", response.Result(), response.Body.String())
	}
}

func TestProxyStreams(t *testing.T) {
	release := make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: ready\n\n")
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer backend.Close()
	defer close(release)
	front := httptest.NewServer(newHandler(coreURL(backend.URL), os.DirFS("web"), os.DirFS("templates"), ""))
	defer front.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	response, err := client.Get(front.URL + "/api/events")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	line, err := bufio.NewReader(response.Body).ReadString('\n')
	if err != nil || line != "data: ready\n" {
		t.Fatalf("stream not flushed: %q %v", line, err)
	}
}

// The native host must compose the same upgrade-aware lifecycle as the public Core.
func TestNativeHostShutdownClosesUpgradedConnection(t *testing.T) {
	upstreamClosed := make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, buffer, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer connection.Close()
		_, _ = buffer.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		_ = buffer.Flush()
		_, _ = io.Copy(io.Discard, connection)
		close(upstreamClosed)
	}))
	defer backend.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := corehost.NewServer(listener.Addr().String(), newHandler(coreURL(backend.URL), os.DirFS("web"), os.DirFS("templates"), ""))
	defer server.Close()
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	connection, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(3 * time.Second))
	_, _ = fmt.Fprintf(connection, "GET /api/terminal/ws HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n", listener.Addr())
	reader := bufio.NewReader(connection)
	response, err := http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade failed: %v %v", response, err)
	}
	deadline, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := server.Shutdown(deadline); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.ReadByte(); err != io.EOF {
		t.Fatalf("upgraded connection remained open: %v", err)
	}
	select {
	case <-upstreamClosed:
	case <-deadline.Done():
		t.Fatal("private upgraded connection remained open")
	}
	if err := <-served; err != http.ErrServerClosed {
		t.Fatalf("unexpected server exit: %v", err)
	}
}
