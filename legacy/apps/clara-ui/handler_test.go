package ui

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func TestPagesWithoutCore(t *testing.T) {
	backend := httptest.NewServer(http.NotFoundHandler())
	backend.Close()
	handler := NewHandler(os.DirFS("web"), os.DirFS("templates"), http.NotFoundHandler())
	for _, path := range []string{"/chat", "/calendar", "/todos", "/overview", "/profile", "/playbooks", "/runs", "/desktop", "/files", "/media", "/memory", "/skills", "/settings/runtime", "/settings/sound-library", "/settings/model-templates", "/settings/identity", "/settings/automation", "/settings/memory", "/settings/compaction", "/settings/tools", "/settings/raw", "/connect", "/diagnostics", "/more", "/vendor/alpine.min.js", "/favicon.ico", "/favicon.svg", "/robots.txt"} {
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
	for path, want := range map[string]int{"/": 302, "/settings": 302, "/settings/unknown": 404, "/unknown": 404, "/config.json": 404, "/api/auth/status": 404} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("GET", path, nil))
		if response.Code != want {
			t.Errorf("%s: got %d, want %d", path, response.Code, want)
		}
	}
}

func TestNotificationWorkerAndExistingConversationLinks(t *testing.T) {
	assets := fstest.MapFS{"generated/firebase-messaging-sw.min.js": {Data: []byte("self.workerReady = true")}}
	handler := NewHandler(assets, os.DirFS("templates"), nil)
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
	handler := NewHandler(os.DirFS("web"), os.DirFS("templates"), nil)
	for source, target := range map[string]string{
		"/sessions": "/chat", "/archive?session=saved": "/chat?session=saved", "/artifacts?kind=image": "/media?kind=image",
		"/app": "/chat", "/app/": "/chat", "/app/calendar": "/calendar", "/app/todos?filter=active": "/todos?filter=active",
		"/app/files?path=notes%2F%CE%B1.txt": "/files?path=notes%2F%CE%B1.txt", "/app/artifacts": "/media", "/app/missing-route": "/overview",
		"/settings?from=menu": "/settings/runtime?from=menu", "/app/settings": "/settings/runtime", "/app/settings/identity": "/settings/identity",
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
	handler := NewHandler(os.DirFS("web"), os.DirFS(dir), nil)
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
