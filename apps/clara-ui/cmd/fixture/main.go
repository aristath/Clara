// The fixture host is used only by isolated browser checks.
package main

import (
	"context"
	"encoding/json"
	"errors"
	ui "github.com/aristath/Clara/apps/clara-ui"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	var config struct {
		Listen      string `json:"listen"`
		CoreBaseURL string `json:"coreBaseUrl"`
	}
	data, err := os.ReadFile("config.json")
	if err != nil {
		log.Fatal(err)
	}
	if err = json.Unmarshal(data, &config); err != nil {
		log.Fatal(err)
	}
	upstream, err := url.ParseRequestURI(config.CoreBaseURL)
	if err != nil {
		log.Fatal(err)
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(upstream)
		r.Out.Host = r.In.Host
		r.Out.URL.RawQuery = r.In.URL.RawQuery
	}, FlushInterval: -1}
	server := &http.Server{Addr: config.Listen, Handler: ui.NewHandler(os.DirFS("web"), os.DirFS("templates"), proxy), ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	drained := make(chan struct{})
	go func() {
		<-ctx.Done()
		deadline, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(deadline)
		close(drained)
	}()
	if err = server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-drained
}
