package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"html/template"
	"io/fs"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"time"
)

type config struct {
	Listen      string `json:"listen"`
	CoreBaseURL string `json:"coreBaseUrl"`
}

func newHandler(core *url.URL, assets, views fs.FS) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(core)
			r.Out.Host = r.In.Host
			r.SetXForwarded()
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("Core unavailable for %s %s: %v", r.Method, r.URL.Path, err)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"message":"Local Core is not running."}`))
		},
	}
	mux := http.NewServeMux()
	mux.Handle("/api/", proxy)
	files := http.FileServerFS(assets)
	mux.Handle("/vendor/", files)
	mux.Handle("/generated/", files)
	mux.Handle("/favicon.svg", files)
	mux.HandleFunc("/generated/firebase-messaging-sw.min.js", func(w http.ResponseWriter, r *http.Request) {
		// The native UI lives at /chat, outside the generated asset directory.
		w.Header().Set("Service-Worker-Allowed", "/")
		files.ServeHTTP(w, r)
	})
	mux.HandleFunc("/app/chat", func(w http.ResponseWriter, r *http.Request) {
		// Existing Android notification links keep reaching the saved conversation.
		target := "/chat"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusFound)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/chat", http.StatusFound)
			return
		}
		page := "chat"
		if r.URL.Path == "/calendar" {
			page = "calendar"
		} else if r.URL.Path == "/todos" {
			page = "todos"
		} else if r.URL.Path == "/overview" {
			page = "overview"
		} else if r.URL.Path == "/profile" {
			page = "profile"
		} else if r.URL.Path == "/playbooks" {
			page = "playbooks"
		} else if r.URL.Path == "/runs" {
			page = "runs"
		} else if r.URL.Path == "/desktop" {
			page = "desktop"
		} else if r.URL.Path == "/files" {
			page = "files"
		} else if r.URL.Path == "/media" {
			page = "media-library"
		} else if r.URL.Path == "/memory" {
			page = "memory"
		} else if r.URL.Path == "/skills" {
			page = "skills"
		} else if r.URL.Path == "/settings" {
			page = "settings"
		} else if r.URL.Path == "/diagnostics" {
			page = "diagnostics"
		} else if r.URL.Path == "/connect" {
			page = "connect"
		} else if r.URL.Path != "/chat" {
			http.NotFound(w, r)
			return
		}
		// Read templates on each request so local edits appear on refresh.
		view, err := template.ParseFS(views, "layout.html", "pages/"+page+".html", "components/*.html")
		var rendered bytes.Buffer
		if err == nil {
			err = view.ExecuteTemplate(&rendered, "layout.html", nil)
		}
		if err != nil {
			log.Printf("Rendering %s: %v", page, err)
			http.Error(w, "This page could not be loaded. Please try again.", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(rendered.Bytes())
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func main() {
	data, err := os.ReadFile("config.json")
	if err != nil {
		log.Fatal(err)
	}
	var cfg config
	if err := json.Unmarshal(data, &cfg); err != nil {
		log.Fatal(err)
	}
	core, err := url.ParseRequestURI(cfg.CoreBaseURL)
	if err != nil || (core.Scheme != "http" && core.Scheme != "https") {
		log.Fatal("config.json needs an HTTP coreBaseUrl")
	}
	server := &http.Server{
		Addr:              cfg.Listen,
		Handler:           newHandler(core, os.DirFS("web"), os.DirFS("templates")),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("Clara UI: http://%s (Core: %s)", cfg.Listen, cfg.CoreBaseURL)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
