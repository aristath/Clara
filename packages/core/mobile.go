package core

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	auth "github.com/aristath/go-auth"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type mobileAccess struct {
	auth    *AuthApplication
	root    string
	mu      sync.Mutex
	started bool
	workers sync.WaitGroup
	server  *Server
	host    string
	port    int
	source  mobileSource
}

// Positive configuration observations travel with the existing auth handoff.
// A temporarily missing known source must not silently disable remote access.
type mobileSource struct {
	Root  *storage.DirectoryIdentity `json:"root,omitempty"`
	Edge  *storage.DirectoryIdentity `json:"edge,omitempty"`
	Known bool                       `json:"known,omitempty"`
}

func (m *mobileAccess) observe(value *j.Object) error {
	var source mobileSource
	if err := json.Unmarshal(j.Encode(value), &source); err != nil {
		return err
	}
	if source.Root != nil && (source.Root.Path != m.root || source.Root.ID == "") || source.Edge != nil && (source.Edge.Path != filepath.Join(m.root, "edge") || source.Edge.ID == "") {
		return errors.New("Original mobile configuration source is required")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.source.Root == nil {
		m.source.Root = source.Root
	}
	if m.source.Edge == nil {
		m.source.Edge = source.Edge
	}
	m.source.Known = m.source.Known || source.Known
	return nil
}

func (m *mobileAccess) observations() *j.Object {
	m.mu.Lock()
	defer m.mu.Unlock()
	value := j.New("known", m.source.Known)
	if identity := m.source.Root; identity != nil {
		value.Set("root", j.New("path", identity.Path, "id", identity.ID))
	}
	if identity := m.source.Edge; identity != nil {
		value.Set("edge", j.New("path", identity.Path, "id", identity.ID))
	}
	return value
}

func (m *mobileAccess) state() *j.Object {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.server == nil {
		return j.New("enabled", false, "host", nil, "port", nil)
	}
	return j.New("enabled", true, "host", m.host, "port", m.port)
}

var mobileHostname = regexp.MustCompile(`^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$`)
var mobilePeer = regexp.MustCompile(`^[0-9a-fA-F:.]+$`)

func (m *mobileAccess) configuration() (string, int, error) {
	if err := m.auth.restore(m.auth.ctx); err != nil {
		return "", 0, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.source.Root == nil {
		identity, err := storage.SnapshotDirectory(m.root)
		if err != nil {
			return "", 0, err
		}
		m.source.Root = identity
	}
	if err := m.source.Root.Check(); err != nil {
		return "", 0, err
	}
	if m.source.Edge != nil {
		if err := m.source.Edge.Check(); err != nil {
			return "", 0, err
		}
	}
	data, err := storage.ReadRegularFile(filepath.Join(m.root, "edge/cloudflare-proxy.json"))
	if os.IsNotExist(err) && !m.source.Known {
		return "", 0, nil
	}
	if err != nil {
		return "", 0, err
	}
	m.source.Known = true
	if m.source.Edge == nil {
		m.source.Edge, err = storage.SnapshotDirectory(filepath.Join(m.root, "edge"))
		if err != nil {
			return "", 0, err
		}
	}
	value, err := j.Decode(data)
	if err != nil {
		return "", 0, err
	}
	config := obj(value)
	if config.Get("enabled") == false {
		return "", 0, nil
	}
	host, ok := config.Get("host").(string)
	if !ok || !mobileHostname.MatchString(host) {
		return "", 0, errors.New("Remote hostname is invalid")
	}
	origin, err := url.Parse("https://" + host)
	if err != nil || origin.Hostname() == "" {
		return "", 0, errors.New("Remote hostname is invalid")
	}
	port := float64(44444)
	if config.Get("port") != nil {
		var ok bool
		port, ok = config.Get("port").(float64)
		if !ok {
			return "", 0, errors.New("Remote proxy port is invalid")
		}
	}
	if port < 1 || port > 65535 || port != float64(int(port)) {
		return "", 0, errors.New("Remote proxy port is invalid")
	}
	host = strings.ToLower(origin.Hostname())
	if text := origin.Port(); text != "" {
		number, err := strconv.Atoi(text)
		if err != nil || number > 65535 {
			return "", 0, errors.New("Remote hostname is invalid")
		}
		if number != 443 {
			host = net.JoinHostPort(host, strconv.Itoa(number))
		}
	}
	return host, int(port), nil
}

// The application owns the existing tunnel's loopback endpoint. The tunnel
// service itself is independent; Core never provisions or restarts it.
func (a *Application) StartMobileAccess(targetPort int) {
	m := a.authentication.mobile
	m.mu.Lock()
	if m.started || m.auth.ctx.Err() != nil {
		m.mu.Unlock()
		return
	}
	m.started = true
	m.workers.Add(1)
	m.mu.Unlock()
	go func() {
		defer m.workers.Done()
		failed := false
		for m.auth.ctx.Err() == nil {
			host, port, err := m.configuration()
			if err == nil {
				err = m.auth.remember(m.auth.ctx)
			}
			if err == nil && host == "" {
				return
			}
			if err == nil {
				var listener net.Listener
				listener, err = net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
				if err == nil {
					target := &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(targetPort))}
					gateway := newMobileGateway(m.auth, target, host)
					server := NewServer(listener.Addr().String(), gateway)
					m.mu.Lock()
					if m.auth.ctx.Err() != nil {
						m.mu.Unlock()
						listener.Close()
						gateway.close()
						return
					}
					m.server, m.host, m.port = server, host, listener.Addr().(*net.TCPAddr).Port
					m.mu.Unlock()
					go a.domains.EmitActivity(j.New("type", "mobile.ready", "host", host, "port", float64(port)))
					failed = false
					err = server.Serve(listener)
					gateway.close()
					server.Close()
					m.mu.Lock()
					m.server = nil
					m.host = ""
					m.port = 0
					m.mu.Unlock()
				}
			}
			if m.auth.ctx.Err() != nil {
				return
			}
			log.Printf("Remote web access will retry: %v", err)
			if !failed {
				failed = true
				go a.domains.EmitActivity(j.New("type", "mobile.failed", "error", "Could not start authenticated remote web access"))
			}
			select {
			case <-m.auth.ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}()
}

func (m *mobileAccess) close() {
	m.mu.Lock()
	server := m.server
	m.mu.Unlock()
	if server != nil {
		server.Close()
	}
	m.workers.Wait()
}

type mobileClient struct {
	cookie string
	cancel context.CancelFunc
}
type mobileAttempt struct {
	expires time.Time
	count   int
}
type mobileGateway struct {
	auth     *AuthApplication
	host     string
	proxy    *httputil.ReverseProxy
	ctx      context.Context
	close    context.CancelFunc
	mu       sync.Mutex
	clients  map[*mobileClient]struct{}
	attempts map[string]*mobileAttempt
}

func newMobileGateway(a *AuthApplication, target *url.URL, host string) *mobileGateway {
	ctx, cancel := context.WithCancel(a.ctx)
	g := &mobileGateway{auth: a, host: host, ctx: ctx, close: cancel, clients: map[*mobileClient]struct{}{}, attempts: map[string]*mobileAttempt{}}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DisableKeepAlives = true
	transport.DisableCompression = true
	transport.ForceAttemptHTTP2 = false
	g.proxy = &httputil.ReverseProxy{Transport: transport, FlushInterval: -1, Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		p.Out.Host = host
		for key := range p.Out.Header {
			lower := strings.ToLower(key)
			if lower == "authorization" || lower == "forwarded" || strings.HasPrefix(lower, "x-forwarded-") || strings.HasPrefix(lower, "x-clara-") && lower != "x-clara-expected-user" {
				p.Out.Header.Del(key)
			}
		}
		p.Out.Header.Set("X-Forwarded-Proto", "https")
	}, ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) { mobileReject(w, 502) }}
	go g.watch()
	return g
}

func mobileReject(w http.ResponseWriter, status int) {
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if status == 401 {
		_, _ = w.Write([]byte("Pair this device to access Clara"))
	} else {
		_, _ = w.Write([]byte("Request rejected"))
	}
}
func (g *mobileGateway) verified(ctx context.Context, cookie string) bool {
	if cookie == "" || g.auth.restore(ctx) != nil {
		return false
	}
	reply := g.auth.owner.Call("mobile", j.New("command", "verify", "input", j.New("cookie", cookie), "at", float64(g.auth.clock().UnixMilli())))
	return !reply.Has("error") && obj(reply.Get("result")).Get("value") != nil && g.auth.remember(ctx) == nil
}
func (g *mobileGateway) admit(r *http.Request) bool {
	peer, _, _ := net.SplitHostPort(r.RemoteAddr)
	if forwarded := r.Header.Get("CF-Connecting-IP"); len(forwarded) <= 64 && mobilePeer.MatchString(forwarded) {
		peer = forwarded
	}
	now := g.auth.clock()
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.attempts) >= 4096 {
		for key, value := range g.attempts {
			if !value.expires.After(now) {
				delete(g.attempts, key)
			}
		}
	}
	attempt := g.attempts[peer]
	if attempt == nil || !attempt.expires.After(now) {
		if attempt == nil && len(g.attempts) >= 4096 {
			return false
		}
		attempt = &mobileAttempt{expires: now.Add(time.Minute)}
		g.attempts[peer] = attempt
	}
	attempt.count++
	return attempt.count <= 120
}
func (g *mobileGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw := r.RequestURI
	if raw == "" {
		raw = r.URL.RequestURI()
	}
	if !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || r.Host != g.host {
		mobileReject(w, 403)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(g.ctx, cancel)
	defer stop()
	r = r.WithContext(ctx)
	upgrade := r.Header.Get("Upgrade") != ""
	bootstrap := !upgrade && r.Method == "POST" && (r.URL.Path == "/api/mobile/challenge" || r.URL.Path == "/api/mobile/authenticate" || r.URL.Path == "/api/mobile/session")
	if bootstrap {
		if r.ContentLength > 4096 {
			mobileReject(w, 413)
			return
		}
		if !g.admit(r) {
			mobileReject(w, 429)
			return
		}
	} else {
		if upgrade && r.Header.Get("Origin") != "https://"+g.host {
			mobileReject(w, 403)
			return
		}
		cookie := auth.CookieValues(requestHeader(r, "Cookie"))[auth.DeviceCookie]
		if !g.verified(r.Context(), cookie) {
			mobileReject(w, 401)
			return
		}
		if !upgrade && r.Method != "GET" && r.Method != "HEAD" && r.Header.Get("Origin") != "https://"+g.host {
			mobileReject(w, 403)
			return
		}
		client := &mobileClient{cookie: cookie, cancel: cancel}
		g.mu.Lock()
		g.clients[client] = struct{}{}
		g.mu.Unlock()
		defer func() { g.mu.Lock(); delete(g.clients, client); g.mu.Unlock() }()
	}
	g.proxy.ServeHTTP(upgradeResponse{w}, r)
}
func (g *mobileGateway) watch() {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-g.ctx.Done():
			g.mu.Lock()
			for client := range g.clients {
				client.cancel()
			}
			g.mu.Unlock()
			return
		case <-ticker.C:
			g.mu.Lock()
			clients := make([]*mobileClient, 0, len(g.clients))
			for client := range g.clients {
				clients = append(clients, client)
			}
			g.mu.Unlock()
			for _, client := range clients {
				if !g.verified(g.ctx, client.cookie) {
					client.cancel()
				}
			}
		}
	}
}
