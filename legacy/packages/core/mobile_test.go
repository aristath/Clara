package core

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
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aristath/Clara/packages/core/domains"
	j "github.com/aristath/go-storage/jsonvalue"
)

func pairedMobileFixture(t *testing.T) (*AuthApplication, string) {
	t.Helper()
	a, handler := authFixture(t)
	login := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	qr := nativeRequest(handler, "GET", "/api/mobile/qr", "", responseCookie(login))
	proof, _ := nativeDeviceProof(t, handler, qr)
	handoff := decodeAuth(t, proof).Get("handoff").(string)
	session := nativeRequest(handler, "POST", "/api/mobile/session", "handoff="+handoff, "")
	if session.Code != 303 {
		t.Fatal(session.Code, session.Body.String())
	}
	return a, responseCookie(session)
}

func TestMobileListenerRetriesBindAndClosesWithItsApplication(t *testing.T) {
	a, _ := authFixture(t)
	a.mobile.server = nil
	owner := domains.New(a.mobile.root, t.TempDir(), "user-1", nil)
	defer owner.Close()
	application := &Application{authentication: a, domains: owner}
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	defer target.Close()
	endpoint, _ := url.Parse(target.URL)
	targetPort, _ := strconv.Atoi(endpoint.Port())
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	port := busy.Addr().(*net.TCPAddr).Port
	if err := os.Mkdir(filepath.Join(a.mobile.root, "edge"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(a.mobile.root, "edge/cloudflare-proxy.json"), j.Encode(j.New("host", "paired.example", "port", float64(port))), 0600); err != nil {
		t.Fatal(err)
	}
	application.StartMobileAccess(targetPort)
	deadline := time.Now().Add(3 * time.Second)
	for a.mobile.observations().Get("known") != true {
		if time.Now().After(deadline) {
			t.Fatal("Mobile startup did not observe its source")
		}
		time.Sleep(time.Millisecond)
	}
	if a.mobile.state().Get("enabled") != false {
		t.Fatal("Busy listener reported ready")
	}
	busy.Close()
	for a.mobile.state().Get("enabled") != true {
		if time.Now().After(deadline) {
			t.Fatal("Mobile did not recover its occupied port")
		}
		time.Sleep(time.Millisecond)
	}
	request, _ := http.NewRequest("GET", "http://"+busy.Addr().String()+"/app/chat", nil)
	request.Host = "paired.example"
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 401 {
		t.Fatal("Unpaired listener admitted browser", response.StatusCode)
	}
	a.cancel()
	a.mobile.close()
	if a.mobile.state().Get("enabled") != false {
		t.Fatal("Shutdown retained enabled state")
	}
	if connection, err := net.DialTimeout("tcp", busy.Addr().String(), time.Second); err == nil {
		connection.Close()
		t.Fatal("Application shutdown leaked mobile listener")
	}
}

func TestMobileWebSocketPreservesHandshakeBytesAndEndsRevokedOrExpiredAccess(t *testing.T) {
	for _, reason := range []string{"revoked", "expired", "shutdown"} {
		t.Run(reason, func(t *testing.T) {
			a, cookie := pairedMobileFixture(t)
			var offset atomic.Int64
			a.clock = func() time.Time { return time.Now().Add(time.Duration(offset.Load()) * time.Millisecond) }
			finished := make(chan struct{})
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-Clara-Service-Token") != "" || r.Host != "paired.example" {
					t.Error("Untrusted upgraded headers", r.Header)
				}
				connection, stream, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				defer connection.Close()
				defer close(finished)
				fmt.Fprint(stream, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Native-Fixture: retained\r\n\r\nupstream-head")
				stream.Flush()
				data := make([]byte, len("client-head"))
				if _, err := io.ReadFull(stream, data); err != nil || string(data) != "client-head" {
					t.Error("Client handshake head lost", string(data), err)
					return
				}
				connection.Write(data)
				io.Copy(io.Discard, stream)
			}))
			defer target.Close()
			upstream, _ := url.Parse(target.URL)
			gateway := newMobileGateway(a, upstream, "paired.example")
			defer gateway.close()
			server := httptest.NewServer(gateway)
			defer server.Close()
			client, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			client.SetDeadline(time.Now().Add(4 * time.Second))
			fmt.Fprintf(client, "GET /api/live/ws?expectedUser=user-1 HTTP/1.1\r\nHost: paired.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: https://paired.example\r\nCookie: %s\r\nX-Clara-Service-Token: forged\r\n\r\nclient-head", cookie)
			reader := bufio.NewReader(client)
			response, err := http.ReadResponse(reader, nil)
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != 101 || response.Header.Get("X-Native-Fixture") != "retained" {
				t.Fatal(response)
			}
			bytes := make([]byte, len("upstream-headclient-head"))
			if _, err := io.ReadFull(reader, bytes); err != nil || string(bytes) != "upstream-headclient-head" {
				t.Fatal("Upgrade bytes changed", string(bytes), err)
			}
			switch reason {
			case "revoked":
				devices := a.owner.Call("listDevices", j.New("user", "user-1")).Get("result").([]any)
				a.owner.Call("revokeDevice", j.New("id", obj(devices[0]).Get("id")))
			case "expired":
				offset.Add(3600001)
			case "shutdown":
				gateway.close()
			}
			if _, err := reader.ReadByte(); err == nil {
				t.Fatal("Unauthorized stream remained open")
			} else if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
				t.Fatal("Authorization change did not close upgrade", err)
			}
			select {
			case <-finished:
			case <-time.After(time.Second):
				t.Fatal("Upstream socket leaked")
			}
		})
	}
}

func TestMobileBootstrapBoundsAndRateLimitDoNotRequireAnExistingCookie(t *testing.T) {
	a, _ := authFixture(t)
	var forwarded atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { forwarded.Add(1); w.WriteHeader(200) }))
	defer target.Close()
	upstream, _ := url.Parse(target.URL)
	g := newMobileGateway(a, upstream, "paired.example")
	defer g.close()
	request := func(path, payload, peer string) int {
		r := httptest.NewRequest("POST", path, strings.NewReader(payload))
		r.Host = "paired.example"
		r.Header.Set("CF-Connecting-IP", peer)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		return w.Code
	}
	if status := request("/api/mobile/challenge", strings.Repeat("x", 4097), "192.0.2.1"); status != 413 {
		t.Fatal(status)
	}
	for i := 0; i < 120; i++ {
		if status := request("/api/mobile/challenge", "{}", "192.0.2.1"); status != 200 {
			t.Fatal(i, status)
		}
	}
	if status := request("/api/mobile/authenticate", "{}", "192.0.2.1"); status != 429 {
		t.Fatal(status)
	}
	if status := request("/api/mobile/session", "handoff=controlled", "192.0.2.2"); status != 200 {
		t.Fatal(status)
	}
	if status := request("/app/chat", "{}", "192.0.2.3"); status != 401 {
		t.Fatal(status)
	}
	if forwarded.Load() != 121 {
		t.Fatal("Rejected requests reached Core", forwarded.Load())
	}
}

func TestMobileConfigurationKeepsKnownSourcesDuringOutages(t *testing.T) {
	a, _ := authFixture(t)
	m := a.mobile
	if host, _, err := m.configuration(); err != nil || host != "" {
		t.Fatal(host, err)
	}
	directory := filepath.Join(m.root, "edge")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "cloudflare-proxy.json")
	if err := os.WriteFile(path, []byte(`{"host":"Clara.Example:00443","port":null}`), 0600); err != nil {
		t.Fatal(err)
	}
	if host, port, err := m.configuration(); err != nil || host != "clara.example" || port != 44444 {
		t.Fatal(host, port, err)
	}
	if err := a.remember(t.Context()); err != nil {
		t.Fatal(err)
	}
	observed := m.observations()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.configuration(); err == nil {
		t.Fatal("Known missing configuration disabled the listener")
	}
	replacement := &mobileAccess{auth: a, root: m.root}
	encoded, _ := j.Decode(j.Encode(observed))
	if err := replacement.observe(obj(encoded)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := replacement.configuration(); err == nil {
		t.Fatal("Owner replacement forgot known configuration")
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := replacement.configuration(); err != nil {
		t.Fatal("Restored configuration did not recover", err)
	}
	if err := os.Rename(directory, directory+"-original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := replacement.configuration(); err == nil {
		t.Fatal("Replacement directory became fresh configuration")
	}
}

func TestMobileGatewayUsesNativePairingAndStripsUntrustedHeaders(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	a, cookie := pairedMobileFixture(t)
	seen := make(chan *http.Request, 1)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Clone(context.Background())
		w.Header().Add("Set-Cookie", "fixture=one")
		w.Header().Add("Set-Cookie", "fixture2=two")
		w.Write([]byte("native bytes"))
	}))
	defer target.Close()
	upstream, _ := url.Parse(target.URL)
	gateway := newMobileGateway(a, upstream, "paired.example")
	defer gateway.close()
	request := func(method, host, origin, cookie string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://"+host+"/api/fixture?q=literal%20value", strings.NewReader("payload"))
		r.RequestURI = r.URL.RequestURI()
		r.Header.Set("Cookie", cookie)
		r.Header.Set("Origin", origin)
		for _, key := range []string{"Authorization", "X-Clara-Service-Token", "X-Clara-Service-User", "X-Clara-Proxy-Owner", "X-Clara-Local-Service-Request", "X-Forwarded-Host", "Forwarded"} {
			r.Header.Set(key, "untrusted")
		}
		r.Header.Set("X-Clara-Expected-User", "user-1")
		r.Header.Set("Range", "bytes=0-3")
		w := httptest.NewRecorder()
		gateway.ServeHTTP(w, r)
		return w
	}
	if w := request("GET", "wrong.example", "", cookie); w.Code != 403 {
		t.Fatal("wrong host admitted", w.Code)
	}
	if w := request("GET", "paired.example", "", ""); w.Code != 401 {
		t.Fatal("unpaired request admitted", w.Code)
	}
	if w := request("POST", "paired.example", "https://wrong.example", cookie); w.Code != 403 {
		t.Fatal("foreign origin admitted", w.Code)
	}
	w := request("POST", "paired.example", "https://paired.example", cookie)
	if w.Code != 200 || w.Body.String() != "native bytes" || len(w.Header().Values("Set-Cookie")) != 2 {
		t.Fatal(w.Code, w.Body.String(), w.Header())
	}
	observed := <-seen
	if observed.Host != "paired.example" || observed.URL.RequestURI() != "/api/fixture?q=literal%20value" || observed.Header.Get("X-Forwarded-Proto") != "https" || observed.Header.Get("X-Clara-Expected-User") != "user-1" || observed.Header.Get("Range") != "bytes=0-3" {
		t.Fatal("forwarded request changed", observed)
	}
	for _, key := range []string{"Authorization", "X-Clara-Service-Token", "X-Clara-Service-User", "X-Clara-Proxy-Owner", "X-Clara-Local-Service-Request", "X-Forwarded-Host", "Forwarded"} {
		if observed.Header.Get(key) != "" {
			t.Fatal("untrusted header escaped", key)
		}
	}
}

func TestMobileRevocationEndsAnOpenNativeHTTPStream(t *testing.T) {
	a, cookie := pairedMobileFixture(t)
	stopped := make(chan struct{})
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("ready"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(stopped)
	}))
	defer target.Close()
	upstream, _ := url.Parse(target.URL)
	gateway := newMobileGateway(a, upstream, "paired.example")
	defer gateway.close()
	server := httptest.NewServer(gateway)
	defer server.Close()
	request, _ := http.NewRequest("GET", server.URL+"/stream", nil)
	request.Host = "paired.example"
	request.Header.Set("Cookie", cookie)
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	prefix := make([]byte, 5)
	if _, err = io.ReadFull(response.Body, prefix); err != nil || string(prefix) != "ready" {
		t.Fatal("stream did not start", err)
	}
	devices := a.owner.Call("listDevices", j.New("user", "user-1")).Get("result").([]any)
	if reply := a.owner.Call("revokeDevice", j.New("id", obj(devices[0]).Get("id"))); reply.Has("error") {
		t.Fatal(reply)
	}
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("revocation retained the accepted HTTP stream")
	}
	again, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer again.Body.Close()
	if again.StatusCode != 401 {
		t.Fatal("revoked cookie reconnected", again.StatusCode)
	}
}
