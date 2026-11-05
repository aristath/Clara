package core

import (
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

const (
	ProxyTokenHeader = "X-Clara-Proxy-Token"
	ProxyLocalHeader = "X-Clara-Proxy-Local"
	LocalHeader      = "X-Clara-Local-Service-Request"
)

// NewLegacyHandler is shared by the application entry and future native UI host.
// Declared M1 legacy contract (all methods): /api/*, /app, /app/*, /,
// /favicon.ico, /favicon.svg, /robots.txt, and all unmatched paths for Node's
// cookie-aware not-found response. The latter is an explicit legacy owner, not
// error fallback. Later native handlers replace routes before this handler runs;
// an attempted native operation must never dispatch here after failing.
func NewLegacyHandler(upstream *url.URL, credentialPath string) http.Handler {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	// A fresh HTTP/1 connection cannot replay an ambiguous accepted request.
	transport.DisableKeepAlives = true
	transport.ForceAttemptHTTP2 = false
	transport.DisableCompression = true
	return &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(upstream)
			r.Out.Host = r.In.Host
			r.Out.URL.RawQuery = r.In.URL.RawQuery
			for name := range r.Out.Header {
				if strings.EqualFold(name, LocalHeader) || strings.HasPrefix(strings.ToLower(name), "x-clara-proxy-") {
					r.Out.Header.Del(name)
				}
			}
			if token := ServiceAuthToken(credentialPath); token != "" {
				r.Out.Header.Set(ProxyTokenHeader, token)
				local := "0"
				if peer, _, err := net.SplitHostPort(r.In.RemoteAddr); err == nil && net.ParseIP(peer).IsLoopback() {
					local = "1"
				}
				r.Out.Header.Set(ProxyLocalHeader, local)
			}
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("Legacy Core unavailable: %v", err)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"message":"Core is temporarily unavailable"}`))
		},
	}
}
