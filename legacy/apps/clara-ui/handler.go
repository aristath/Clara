// Package ui serves Clara's native HTML pages and locally built browser assets.
package ui

import (
	"bytes"
	"html/template"
	"io/fs"
	"log"
	"net/http"
	"path"
	"strings"
)

var nativePages = map[string]string{
	"/chat": "chat", "/calendar": "calendar", "/todos": "todos", "/overview": "overview",
	"/profile": "profile", "/playbooks": "playbooks", "/runs": "runs", "/desktop": "desktop",
	"/files": "files", "/media": "media-library", "/memory": "memory", "/skills": "skills",
	"/settings/runtime": "settings", "/settings/sound-library": "settings", "/settings/model-templates": "settings",
	"/settings/identity": "settings", "/settings/automation": "settings", "/settings/memory": "settings",
	"/settings/compaction": "settings", "/settings/tools": "settings", "/settings/raw": "settings",
	"/connect": "connect", "/diagnostics": "diagnostics", "/more": "more",
}
var legacyPages = map[string]string{"/": "/chat", "/sessions": "/chat", "/archive": "/chat", "/artifacts": "/media", "/settings": "/settings/runtime"}

func NewHandler(assets, views fs.FS, next http.Handler) http.Handler {
	if next == nil {
		next = http.NotFoundHandler()
	}
	mux := http.NewServeMux()
	mux.Handle("/api/", next)
	mux.Handle("/_clara/", next)
	files := http.FileServerFS(assets)
	mux.Handle("/vendor/", files)
	mux.Handle("/generated/", files)
	mux.Handle("/favicon.svg", files)
	mux.Handle("/favicon.ico", files)
	mux.Handle("/robots.txt", files)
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
			if legacy {
				http.NotFound(w, r)
			} else {
				next.ServeHTTP(w, r)
			}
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
