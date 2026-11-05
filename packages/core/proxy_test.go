package core

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func credential(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "service-auth.json")
	if err := os.WriteFile(path, []byte(`{"token":"fixture-key"}`), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLegacyOutageRecoversWithoutAnotherOwnerOrFakeHealth(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "existing owner ready") })
	backend := httptest.NewServer(handler)
	address := backend.Listener.Addr().String()
	proxy := legacy(t, backend, credential(t))
	backend.Close()
	result := httptest.NewRecorder()
	proxy.ServeHTTP(result, httptest.NewRequest("GET", "http://public/api/health", nil))
	if result.Code != 503 {
		t.Fatal("unavailable legacy advertised healthy", result.Code)
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	replacement := &http.Server{Handler: handler}
	defer replacement.Close()
	go func() { _ = replacement.Serve(listener) }()
	result = httptest.NewRecorder()
	proxy.ServeHTTP(result, httptest.NewRequest("GET", "http://public/api/health", nil))
	if result.Code != 200 || result.Body.String() != "existing owner ready" {
		t.Fatal("proxy did not recover existing upstream", result.Code, result.Body.String())
	}
}

func legacy(t *testing.T, backend *httptest.Server, key string) http.Handler {
	t.Helper()
	u, err := url.Parse(backend.URL)
	if err != nil {
		t.Fatal(err)
	}
	return NewLegacyHandler(u, key)
}

func TestProxyPreservesTheHTTPContractAndPeerAuthority(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Add("Set-Cookie", "selected=user-1; Path=/")
		w.Header().Add("Set-Cookie", "selected=; Max-Age=0; Path=/")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Location", "/app/chat?session=saved")
		w.WriteHeader(307)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"method": r.Method, "uri": r.RequestURI, "host": r.Host,
			"origin": r.Header.Get("Origin"), "cookie": r.Header.Get("Cookie"),
			"guard": r.Header.Get("X-Clara-Expected-User"), "body": string(body),
			"local": r.Header.Get(ProxyLocalHeader), "transport": r.Header.Get(ProxyTokenHeader),
			"marker": r.Header.Get(LocalHeader), "service": r.Header.Get("X-Clara-Service-Token"),
			"user": r.Header.Get("X-Clara-Service-User"), "encoding": r.Header.Get("Accept-Encoding"),
			"forwarded": r.Header.Get("X-Forwarded-For"),
		})
	}))
	defer backend.Close()
	proxy := legacy(t, backend, credential(t))
	for _, peer := range []struct{ address, local string }{
		{"192.0.2.10:9000", "0"}, {"127.42.0.9:9000", "1"}, {"[::ffff:127.0.0.1]:9000", "1"},
	} {
		r := httptest.NewRequest("PATCH", "http://public/api/files/a%2Fb?x=1;2&broken=%zz&value=%2B", strings.NewReader("exact body"))
		r.RemoteAddr = peer.address
		r.Host = "public.example:3000"
		r.Header = http.Header{
			"Origin": {"https://public.example:3000"}, "Cookie": {"signed=session; profile=user-1"},
			"X-Clara-Expected-User": {"user-1"}, "X-Clara-Service-Token": {"caller-service"},
			"X-Clara-Service-User": {"user-2"}, "X-Clara-Proxy-Token": {"forged"},
			"X-Clara-Proxy-Local": {"1"}, "X-Clara-Local-Service-Request": {"1"},
			"X-Forwarded-For": {"127.0.0.1"}, "Connection": {"X-Clara-Proxy-Token"},
		}
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		var got map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
			t.Fatal(err, w.Body.String())
		}
		want := map[string]string{
			"method": "PATCH", "uri": "/api/files/a%2Fb?x=1;2&broken=%zz&value=%2B", "host": r.Host,
			"origin": "https://public.example:3000", "cookie": "signed=session; profile=user-1",
			"guard": "user-1", "body": "exact body", "local": peer.local, "transport": "fixture-key",
			"marker": "", "service": "caller-service", "user": "user-2", "encoding": "", "forwarded": "",
		}
		for key, value := range want {
			if got[key] != value {
				t.Errorf("%s: %q != %q", key, got[key], value)
			}
		}
		if w.Code != 307 || w.Header().Get("Location") != "/app/chat?session=saved" || len(w.Header().Values("Set-Cookie")) != 2 {
			t.Fatal("response contract changed", w.Result())
		}
	}
}

func TestMissingCredentialDoesNotBlockCookieWorkOrForgeServiceAuth(t *testing.T) {
	key := credential(t)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "signed=session" || r.Header.Get(ProxyTokenHeader) != "" || r.Header.Get(ProxyLocalHeader) != "" || r.Header.Get("X-Clara-Service-Token") != "" {
			t.Error("missing credential changed authority/cookie", r.Header)
		}
		w.WriteHeader(204)
	}))
	defer backend.Close()
	if err := os.Remove(key); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "http://public/api/sessions", nil)
	r.Header.Set("Cookie", "signed=session")
	r.Header.Set(ProxyTokenHeader, "forged")
	r.Header.Set(ProxyLocalHeader, "1")
	w := httptest.NewRecorder()
	legacy(t, backend, key).ServeHTTP(w, r)
	if w.Code != 204 {
		t.Fatal(w.Code)
	}
}

func TestProxyDoesNotReencodeCompressedResponses(t *testing.T) {
	var compressed bytes.Buffer
	zip := gzip.NewWriter(&compressed)
	_, _ = zip.Write([]byte("exact original response"))
	_ = zip.Close()
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept-Encoding") != "" {
			t.Error("proxy added compression negotiation")
		}
		w.Header().Set("Content-Encoding", "gzip")
		_, _ = w.Write(compressed.Bytes())
	}))
	defer backend.Close()
	w := httptest.NewRecorder()
	legacy(t, backend, credential(t)).ServeHTTP(w, httptest.NewRequest("GET", "http://public/app/assets/test.js", nil))
	if w.Header().Get("Content-Encoding") != "gzip" || !bytes.Equal(w.Body.Bytes(), compressed.Bytes()) {
		t.Fatal("compressed bytes or headers changed")
	}
}

func TestAnAcceptedRequestWithALostReplyIsNeverReplayed(t *testing.T) {
	for _, sample := range []struct{ method, body string }{{"POST", ""}, {"POST", "accepted output"}, {"GET", ""}} {
		t.Run(sample.method+sample.body, func(t *testing.T) {
			var effects atomic.Int32
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/prime" {
					_, _ = w.Write([]byte("ready"))
					return
				}
				_, _ = io.Copy(io.Discard, r.Body)
				effects.Add(1)
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				_ = conn.Close()
			}))
			defer backend.Close()
			front := httptest.NewServer(legacy(t, backend, credential(t)))
			defer front.Close()
			response, err := front.Client().Get(front.URL + "/prime")
			if err != nil {
				t.Fatal(err)
			}
			_, _ = io.Copy(io.Discard, response.Body)
			_ = response.Body.Close()
			r, _ := http.NewRequest(sample.method, front.URL+"/api/accepted", strings.NewReader(sample.body))
			r.Header.Set("Idempotency-Key", "caller-key")
			response, err = front.Client().Do(r)
			if err != nil {
				t.Fatal(err)
			}
			_ = response.Body.Close()
			if response.StatusCode != 503 || effects.Load() != 1 {
				t.Fatalf("accepted effect replayed: status=%d count=%d", response.StatusCode, effects.Load())
			}
		})
	}
}

func TestPrivateCallbacksAreNeverDispatchedByPublicForwarding(t *testing.T) {
	var calls atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(204) }))
	defer backend.Close()
	handler := legacy(t, backend, credential(t))
	for _, path := range []string{"/_clara/effects", "/_clara/auth", "/_clara/domains"} {
		request := httptest.NewRequest("POST", "http://public"+path, strings.NewReader(`{"action":"seedSoul","userId":"user-1"}`))
		request.Header.Set(ProxyTokenHeader, "fixture-key")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != 404 || calls.Load() != 0 {
			t.Fatal("public forwarding dispatched a private action", path, response.Code, calls.Load())
		}
	}
}
