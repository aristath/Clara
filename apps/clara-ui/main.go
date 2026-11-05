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
	"path"
	"strings"
	"time"
)

type config struct {
	Listen      string `json:"listen"`
	CoreBaseURL string `json:"coreBaseUrl"`
}

var nativePages = map[string]string{
	"/chat": "chat", "/calendar": "calendar", "/todos": "todos", "/overview": "overview",
	"/profile": "profile", "/playbooks": "playbooks", "/runs": "runs", "/desktop": "desktop",
	"/files": "files", "/media": "media-library", "/memory": "memory", "/skills": "skills",
	"/settings": "settings", "/connect": "connect", "/diagnostics": "diagnostics", "/more": "more",
}
var legacyPages = map[string]string{"/": "/chat", "/sessions": "/chat", "/archive": "/chat", "/artifacts": "/media"}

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

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		route := r.URL.Path
		legacy := route == "/app" || strings.HasPrefix(route, "/app/")
		if legacy {
			route = strings.TrimPrefix(route, "/app")
			if route == "" {
				route = "/"
			}
		}
		target, alias := legacyPages[route]
		if alias {
			route = target
		}
		page, ok := nativePages[route]
		if !ok && legacy && path.Ext(route) == "" {
			route = "/overview"
			page = "overview"
			ok = true
		}
		if !ok {
			http.NotFound(w, r)
			return
		}
		if legacy || alias {
			target = route
			if r.URL.RawQuery != "" {
				target += "?" + r.URL.RawQuery
			}
			http.Redirect(w, r, target, http.StatusFound)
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
