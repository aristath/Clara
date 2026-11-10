package core

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	auth "github.com/aristath/go-auth"
	j "github.com/aristath/go-storage/jsonvalue"
)

func authFixture(t *testing.T) (*AuthApplication, http.Handler) {
	t.Helper()
	effects := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_clara/effects" || r.Header.Get(ProxyTokenHeader) != "fixture-key" {
			t.Error("invalid private effect request")
		}
		data, _ := io.ReadAll(r.Body)
		value, _ := j.Decode(data)
		if obj(value).Get("action") == "mobileState" {
			authJSON(w, 200, j.New("value", j.New("enabled", true, "host", "paired.example", "port", 44444)))
			return
		}
		authJSON(w, 200, j.New("value", nil))
	}))
	t.Cleanup(effects.Close)
	upstream, _ := url.Parse(effects.URL)
	app := NewAuthApplication(t.TempDir(), "user-1", credential(t), upstream, upstream)
	t.Cleanup(app.Close)
	if reply := app.owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "user-1", "label", "John"), j.New("id", "user-2", "label", "Mary")})); reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	return app, app.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		identity, ok := IdentityFrom(r)
		if !ok {
			t.Error("legacy request lacks identity")
		}
		authJSON(w, 200, j.New("userId", identity.UserID, "browser", identity.AuthenticatedUserID, "service", identity.ServiceAuthenticated))
	}))
}
func nativeRequest(handler http.Handler, method, path, body, cookie string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://public.example"+path, strings.NewReader(body))
	r.RemoteAddr = "192.0.2.1:5555"
	if cookie != "" {
		r.Header.Set("Cookie", cookie)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, r)
	return response
}
func responseCookie(response *httptest.ResponseRecorder) string {
	pairs := []string{}
	for _, cookie := range response.Header().Values("Set-Cookie") {
		pairs = append(pairs, strings.Split(cookie, ";")[0])
	}
	return strings.Join(pairs, "; ")
}
func TestNativeHTTPAuthenticationPreservesAdmissionAndProfilePrecedence(t *testing.T) {
	_, handler := authFixture(t)
	for _, headers := range []map[string]string{{}, {"X-Clara-Service-User": "user-2"}, {"X-Clara-Proxy-Token": "fixture-key", "X-Clara-Proxy-Identity": `{"userId":"user-2","authenticatedUserId":"user-2"}`}} {
		r := httptest.NewRequest("GET", "http://public.example/api/sessions", nil)
		r.RemoteAddr = "192.0.2.1:9999"
		for key, value := range headers {
			r.Header.Set(key, value)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code != 401 || response.Body.String() != `{"message":"Login required"}` {
			t.Fatal(response.Code, response.Body.String())
		}
	}
	login := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	if login.Code != 200 || login.Body.String() != `{"ok":true,"userId":"user-1"}` {
		t.Fatal(login.Code, login.Body.String())
	}
	cookie := responseCookie(login)
	r := httptest.NewRequest("GET", "http://public.example/api/sessions", nil)
	r.RemoteAddr = "192.0.2.1:9999"
	r.Header.Set("Cookie", cookie+"; clara_user=user-2")
	r.Header.Set("X-Clara-Service-Token", "fixture-key")
	r.Header.Set("X-Clara-Service-User", "user-2")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, r)
	if response.Code != 200 || response.Body.String() != `{"userId":"user-1","browser":"user-1","service":true}` {
		t.Fatal(response.Code, response.Body.String())
	}
	r.Header.Del("Cookie")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, r)
	if response.Body.String() != `{"userId":"user-2","browser":"","service":true}` {
		t.Fatal(response.Body.String())
	}
	status := nativeRequest(handler, "GET", "/api/auth/status", "", cookie)
	var result map[string]any
	if err := json.Unmarshal(status.Body.Bytes(), &result); err != nil || result["activeUserId"] != "user-1" || result["authenticated"] != true {
		t.Fatal(status.Body.String(), err)
	}
	logout := nativeRequest(handler, "POST", "/api/auth/logout", "{}", cookie)
	if logout.Code != 200 || logout.Body.String() != `{"ok":true}` {
		t.Fatal(logout.Code, logout.Body.String())
	}
	if len(logout.Header().Values("Set-Cookie")) != 4 {
		t.Fatal("selection refresh and all three deletions must remain ordered", logout.Header())
	}
}
func TestNativeBodyErrorsAndCookieAdmissionOrder(t *testing.T) {
	_, handler := authFixture(t)
	for _, sample := range []struct {
		path, body string
		status     int
		message    string
	}{
		{"/api/auth/login", "", 400, "Invalid JSON"},
		{"/api/auth/login", "null", 400, "JSON body must be an object"},
		{"/api/auth/login", "{}", 400, "userId is required"},
		{"/api/users/active", "", 400, "userId is required"},
		{"/api/mobile/challenge", strings.Repeat("x", 4097), 413, "Payload Too Large"},
	} {
		response := nativeRequest(handler, "POST", sample.path, sample.body, "")
		if response.Code != sample.status || response.Body.String() != string(j.Encode(j.New("message", sample.message))) || len(response.Header().Values("Set-Cookie")) != 0 {
			t.Fatal(sample.path, response.Code, response.Body.String(), response.Header())
		}
	}
	paired := nativeRequest(handler, "POST", "/api/auth/login", "not-json", auth.DeviceCookie+"=invalid")
	if paired.Code != 403 {
		t.Fatal("paired-device switch guard must precede JSON parsing", paired.Code)
	}
}
func TestOwnerHTTPDoesNotExposeSecretsOrTrustCallerRoots(t *testing.T) {
	app, handler := authFixture(t)
	attempt := func(peer, token, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "http://public.example/_clara/auth", strings.NewReader(body))
		r.RemoteAddr = peer
		if peer == "unix" {
			r = r.WithContext(context.WithValue(r.Context(), ownerTransportKey{}, true))
		}
		r.Header.Set(ProxyTokenHeader, token)
		r.Header.Set(ProxyOwnerHeader, "1")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if response := attempt("192.0.2.1:9000", "fixture-key", `{"op":"profiles"}`); response.Code != 403 {
		t.Fatal(response.Code)
	}
	if response := attempt("127.0.0.1:9000", "", `{"op":"profiles"}`); response.Code != 403 {
		t.Fatal(response.Code)
	}
	if response := attempt("unix", "fixture-key", `{"op":"secret"}`); response.Code != 400 {
		t.Fatal(response.Code)
	}
	unrelated := filepath.Join(t.TempDir(), "must-not-exist")
	response := attempt("unix", "fixture-key", string(j.Encode(j.New("op", "profiles", "root", unrelated, "sharedRoot", unrelated))))
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	if _, err := os.Stat(unrelated); !os.IsNotExist(err) {
		t.Fatal("caller selected another auth directory", err)
	}
	if changed := attempt("unix", "fixture-key", `{"op":"saveProfiles","profiles":[]}`); changed.Code != 400 {
		t.Fatal("unused mutation exposed to remaining Node callers", changed.Code)
	}
	profile := app.owner.Call("details", j.New("user", "user-1"))
	if obj(profile.Get("result")).Get("label") != "John" {
		t.Fatal("read changed canonical profile", profile)
	}
}
func TestNativeSocketAuthRequiresBrowserAndMatchingOrigin(t *testing.T) {
	_, handler := authFixture(t)
	login := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	for _, path := range []string{"/api/live/ws", "/api/terminal/ws", "/api/desktop/ws"} {
		for _, sample := range []struct {
			origin, cookie string
			status         int
		}{{"", responseCookie(login), 403}, {"http://other", responseCookie(login), 403}, {"http://public.example", "", 401}, {"http://public.example", responseCookie(login), 200}} {
			r := httptest.NewRequest("GET", "http://public.example"+path, nil)
			r.Header.Set("Upgrade", "websocket")
			r.Header.Set("Origin", sample.origin)
			r.Header.Set("Cookie", sample.cookie)
			r.Header.Set("X-Clara-Service-Token", "fixture-key")
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != sample.status {
				t.Fatal(path, w.Code, w.Body.String())
			}
		}
	}
}
func TestNativeHEADRetainsHTTPBodySemantics(t *testing.T) {
	_, handler := authFixture(t)
	server := httptest.NewServer(handler)
	defer server.Close()
	response, err := server.Client().Head(server.URL + "/api/auth/status")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil || len(body) != 0 || response.StatusCode != 200 {
		t.Fatal(response.StatusCode, string(body), err)
	}
}

func TestNativeUserCreationReusesOwnerAndRejectsInvalidProfiles(t *testing.T) {
	app, handler := authFixture(t)
	login := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	cookie := responseCookie(login)
	before := app.owner.Call("profiles", j.New()).Get("result")
	for _, body := range []string{`{}`, `{"id":42}`, `{"id":"clara"}`, `{"id":"  "}`} {
		response := nativeRequest(handler, "POST", "/api/users", body, cookie)
		if response.Code != 400 {
			t.Fatal(body, response.Code, response.Body.String())
		}
	}
	if got := app.owner.Call("profiles", j.New()).Get("result"); string(j.Encode(got)) != string(j.Encode(before)) {
		t.Fatal("rejected profile mutated storage", got)
	}
	created := nativeRequest(handler, "POST", "/api/users", `{"id":"New Person","label":"New Person"}`, cookie)
	if created.Code != 201 || created.Body.String() != `{"id":"new-person","label":"New Person"}` {
		t.Fatal(created.Code, created.Body.String())
	}
	profiles := app.owner.Call("profiles", j.New()).Get("result").([]any)
	if len(profiles) != 3 {
		t.Fatal(profiles)
	}
	empty := nativeRequest(handler, "POST", "/api/users/active", `{"userId":""}`, "")
	if empty.Code != 400 || len(empty.Header().Values("Set-Cookie")) != 0 {
		t.Fatal("invalid switch issued cookies", empty.Code, empty.Header())
	}
}

func TestNativeMobilePairingCookiesReplayAndRevocation(t *testing.T) {
	_, handler := authFixture(t)
	login := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	desktop := responseCookie(login)
	qr := nativeRequest(handler, "GET", "/api/mobile/qr", "", desktop)
	decode := func(response *httptest.ResponseRecorder) *j.Object { return decodeAuth(t, response) }
	response, _ := nativeDeviceProof(t, handler, qr)
	if response.Code != 200 || decode(response).Get("userId") != "user-1" {
		t.Fatal(response.Code, response.Body.String())
	}
	handoff := decode(response).Get("handoff").(string)
	rejected := nativeRequest(handler, "POST", "/api/mobile/session", "handoff=invalid;field&handoff="+handoff, "")
	if rejected.Code != 401 {
		t.Fatal("later duplicate bypassed first invalid handoff", rejected.Code)
	}
	session := nativeRequest(handler, "POST", "/api/mobile/session", "handoff="+handoff, "")
	if session.Code != 303 || session.Header().Get("Location") != "/app/chat" {
		t.Fatal(session.Code, session.Body.String())
	}
	deviceCookie := responseCookie(session)
	status := nativeRequest(handler, "GET", "/api/auth/status", "", deviceCookie)
	if status.Code != 200 || decode(status).Get("activeUserId") != "user-1" {
		t.Fatal(status.Code, status.Body.String())
	}
	repeated := nativeRequest(handler, "POST", "/api/mobile/session", "handoff="+handoff, "")
	if repeated.Code != 401 {
		t.Fatal("handoff replayed", repeated.Code)
	}
	switchUser := nativeRequest(handler, "POST", "/api/users/active", `{"userId":"user-2","pin":"0000"}`, deviceCookie)
	if switchUser.Code != 403 {
		t.Fatal("paired profile switched", switchUser.Code)
	}
	devices := nativeRequest(handler, "GET", "/api/mobile/devices", "", desktop)
	rows := decode(devices).Get("devices").([]any)
	if len(rows) != 1 {
		t.Fatal(devices.Body.String())
	}
	id := obj(rows[0]).Get("id")
	revoked := nativeRequest(handler, "POST", "/api/mobile/devices/"+decimal(id)+"/revoke", "{}", desktop)
	if revoked.Code != 200 {
		t.Fatal(revoked.Code, revoked.Body.String())
	}
	closed := nativeRequest(handler, "GET", "/api/sessions", "", deviceCookie)
	if closed.Code != 401 {
		t.Fatal("revoked device remained authorized", closed.Code)
	}
}

func decodeAuth(t *testing.T, response *httptest.ResponseRecorder) *j.Object {
	t.Helper()
	value, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(response.Code, response.Body.String(), err)
	}
	return obj(value)
}
func nativeDeviceProof(t *testing.T, handler http.Handler, qr *httptest.ResponseRecorder) (*httptest.ResponseRecorder, string) {
	t.Helper()
	decode := func(response *httptest.ResponseRecorder) *j.Object { return decodeAuth(t, response) }
	if qr.Code != 200 {
		t.Fatal(qr.Code, qr.Body.String())
	}
	payload, err := url.Parse(decode(qr).Get("payload").(string))
	if err != nil {
		t.Fatal(err)
	}
	token := payload.Query().Get("token")
	if token == "" || payload.Query().Get("url") != "https://paired.example" {
		t.Fatal(payload)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	challenge := nativeRequest(handler, "POST", "/api/mobile/challenge", string(j.Encode(j.New("publicKey", base64.StdEncoding.EncodeToString(encoded), "label", "Phone", "pairingToken", token))), "")
	if challenge.Code != 200 {
		t.Fatal(challenge.Code, challenge.Body.String())
	}
	data := decode(challenge)
	digest := sha256.Sum256([]byte(data.Get("message").(string)))
	signature, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	proof := nativeRequest(handler, "POST", "/api/mobile/authenticate", string(j.Encode(j.New("id", data.Get("id"), "signature", base64.StdEncoding.EncodeToString(signature)))), "")
	return proof, base64.StdEncoding.EncodeToString(encoded)
}

func TestNativeMobileRejectsUnavailableProfileAndRevokesItsDevice(t *testing.T) {
	app, handler := authFixture(t)
	request := httptest.NewRequest("GET", "http://public.example/api/mobile/qr", nil)
	request.RemoteAddr = "192.0.2.1:9000"
	request.Header.Set("X-Clara-Service-Token", "fixture-key")
	request.Header.Set("X-Clara-Service-User", "removed-profile")
	qr := httptest.NewRecorder()
	handler.ServeHTTP(qr, request)
	response, key := nativeDeviceProof(t, handler, qr)
	if response.Code != 401 {
		t.Fatal(response.Code, response.Body.String())
	}
	if device := app.owner.Call("findDeviceByPubkey", j.New("pubkey", key)); device.Get("result") != nil {
		t.Fatal("unavailable profile's device remained usable", device)
	}
}
func TestNativeMobileLogoutInvalidatesPairedCookie(t *testing.T) {
	_, handler := authFixture(t)
	desktop := responseCookie(nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	proof, _ := nativeDeviceProof(t, handler, nativeRequest(handler, "GET", "/api/mobile/qr", "", desktop))
	handoff := decodeAuth(t, proof).Get("handoff").(string)
	session := nativeRequest(handler, "POST", "/api/mobile/session", "handoff="+handoff, "")
	cookie := responseCookie(session)
	if session.Code != 303 {
		t.Fatal(session.Code, session.Body.String())
	}
	logout := nativeRequest(handler, "POST", "/api/auth/logout", "{}", cookie)
	if logout.Code != 200 {
		t.Fatal(logout.Code, logout.Body.String())
	}
	status := nativeRequest(handler, "GET", "/api/auth/status", "", cookie)
	if decodeAuth(t, status).Get("authenticated") != false {
		t.Fatal("signed out paired cookie remained authorized", status.Body.String())
	}
}

func TestNativeDeviceRoutesKeepDecodedNumericIDsAndSingleSegmentMatching(t *testing.T) {
	app, handler := authFixture(t)
	reply := app.owner.Call("registerDevice", j.New("pubkey", "route-fixture", "label", "Phone", "user", "user-1"))
	if reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	desktop := responseCookie(nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	for _, id := range []string{"1", "01", "1e0", "0x1", "%30%78%31", "%201%20"} {
		response := nativeRequest(handler, "POST", "/api/mobile/devices/"+id+"/revoke", "{}", desktop)
		if response.Code != 200 || decodeAuth(t, response).Get("id") != float64(1) {
			t.Fatal(id, response.Code, response.Body.String())
		}
	}
	response := nativeRequest(handler, "POST", "/api/mobile/devices/1/extra/revoke", "{}", desktop)
	if response.Code != 404 || response.Body.String() != `{"message":"Not found"}` {
		t.Fatal("dynamic route accepted multiple segments", response.Code, response.Body.String())
	}
}

func TestNativeLoginLockoutExpiresOnTheApplicationClock(t *testing.T) {
	app, handler := authFixture(t)
	now := time.Now()
	app.clock = func() time.Time { return now }
	for _, status := range []int{401, 401, 423} {
		response := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"1111"}`, "")
		if response.Code != status {
			t.Fatal(response.Code, response.Body.String())
		}
	}
	blocked := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	if blocked.Code != 423 {
		t.Fatal("correct PIN bypassed active lockout", blocked.Code)
	}
	until := decodeAuth(t, blocked).Get("lockedUntil").(float64)
	now = time.UnixMilli(int64(until))
	recovered := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	if recovered.Code != 200 {
		t.Fatal("expired lockout did not recover", recovered.Code, recovered.Body.String())
	}
	now = now.Add(366 * 24 * time.Hour)
	status := nativeRequest(handler, "GET", "/api/auth/status", "", responseCookie(recovered))
	if decodeAuth(t, status).Get("authenticated") != false {
		t.Fatal("expired browser cookie remained authorized")
	}
}

func TestPrivateBrowserReaderRestoresConsumerGuardsBeforeOpeningRecords(t *testing.T) {
	root := t.TempDir()
	original := auth.NewOwner(root, "user-1")
	cookies, err := original.SessionCookies("user-1", float64(time.Now().UnixMilli()))
	if err != nil {
		t.Fatal(err)
	}
	state := original.Observe(nil)
	original.Close()
	for _, name := range []string{"auth.json", "paired-devices.json", "security.initialized"} {
		if err := os.Remove(filepath.Join(root, "shared", name)); err != nil {
			t.Fatal(err)
		}
	}
	app := NewAuthApplication(root, "user-1", "", &url.URL{Scheme: "unix", Path: "unused"}, &url.URL{Scheme: "unix", Path: "unused"})
	defer app.Close()
	body := j.Encode(j.New("op", "browserUser", "cookie", strings.Split(cookies[0], ";")[0], "state", state))
	request := httptest.NewRequest("POST", "http://core/_clara/auth", strings.NewReader(string(body)))
	request = request.WithContext(context.WithValue(request.Context(), ownerTransportKey{}, true))
	request.Header.Set(ProxyOwnerHeader, "1")
	response := httptest.NewRecorder()
	app.Handler(http.NotFoundHandler()).ServeHTTP(response, request)
	if response.Code != 200 || obj(decodeAuth(t, response).Get("value")).Get("result") != "" {
		t.Fatal(response.Code, response.Body.String())
	}
	for _, name := range []string{"auth.json", "paired-devices.json", "security.initialized"} {
		if _, err := os.Stat(filepath.Join(root, "shared", name)); !os.IsNotExist(err) {
			t.Fatal("private reader bootstrapped missing credentials", name, err)
		}
	}
	if !j.DeepEqual(obj(decodeAuth(t, response).Get("value")).Get("state"), state) {
		t.Fatal("reader lost consumer observations")
	}
}

func TestNativeServiceHeadersKeepPredecessorByteStringWhitespace(t *testing.T) {
	_, handler := authFixture(t)
	for _, authorization := range []string{"Bearer fixture-key", "Bearer\xa0fixture-key"} {
		r := httptest.NewRequest("GET", "http://public.example/api/sessions", nil)
		r.RemoteAddr = "192.0.2.1:1234"
		r.Header.Set("Authorization", authorization)
		r.Header.Set("X-Clara-Service-User", "\xa0")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != 200 || decodeAuth(t, w).Get("userId") != "user-1" {
			t.Fatal("service whitespace changed profile selection", w.Code, w.Body.String())
		}
	}
}

// Captured with the predecessor's Fetch/JSON/URLSearchParams readers, rather
// than deriving expected decoding from the new Go implementation.
func TestNativeBodyReadersMatchNodeCapture(t *testing.T) {
	var fixture struct {
		Cases []struct {
			Name, Body, Error string
			Optional          bool
			Value             json.RawMessage
		}
		Forms []struct{ Raw, Expected string }
	}
	data, err := os.ReadFile("testdata/node-bodies.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, sample := range fixture.Cases {
		t.Run(sample.Name, func(t *testing.T) {
			body, err := base64.StdEncoding.DecodeString(sample.Body)
			if err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			request := httptest.NewRequest("POST", "http://public/api/auth/login", strings.NewReader(string(body)))
			got, ok := readAuthObject(response, request, sample.Optional)
			if sample.Error != "" {
				if ok || response.Code != 400 || response.Body.String() != string(j.Encode(j.New("message", sample.Error))) {
					t.Fatal(ok, response.Code, response.Body.String())
				}
				return
			}
			want, err := j.Decode(sample.Value)
			if err != nil || !ok || string(j.Encode(got)) != string(j.Encode(want)) {
				t.Fatal(ok, string(j.Encode(got)), string(sample.Value), err)
			}
		})
	}
	for _, sample := range fixture.Forms {
		if got := formValue(sample.Raw, "handoff"); got != sample.Expected {
			t.Errorf("%q: %q != %q", sample.Raw, got, sample.Expected)
		}
	}
	_, handler := authFixture(t)
	login := nativeRequest(handler, "POST", "/api/auth/login", "\ufeff"+`{"userId":"user-1","pin":"0000"}`, "")
	if login.Code != 200 || responseCookie(login) == "" {
		t.Fatal(login.Code, login.Body.String())
	}
}

func TestWebSocketOriginAdmissionMatchesNodeCapture(t *testing.T) {
	var fixture struct {
		Cases []struct {
			Raw, Host string
			Status    int
		}
	}
	data, err := os.ReadFile("testdata/node-origins.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	_, handler := authFixture(t)
	cookie := responseCookie(nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	for _, sample := range fixture.Cases {
		r := httptest.NewRequest("GET", "http://"+sample.Host+"/api/live/ws", nil)
		r.Header.Set("Upgrade", "websocket")
		r.Header.Set("Origin", sample.Raw)
		r.Header.Set("Cookie", cookie)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code != sample.Status || sample.Status != 200 && (response.Body.Len() != 0 || response.Header().Get("Connection") != "close") {
			t.Errorf("%q for %s: %d %s != %d", sample.Raw, sample.Host, response.Code, response.Body.String(), sample.Status)
		}
	}
}

func TestRejectedSocketOriginDoesNotInitializeCredentials(t *testing.T) {
	app, handler := authFixture(t)
	before := string(j.Encode(app.owner.Observe(nil)))
	for _, sample := range []struct {
		path, origin string
		status       int
	}{
		{"/api/live/ws", "http://other.example", 403},
		{"/api/live/ws", "null", 400},
		{"/api/not-a-socket", "http://public.example", 404},
	} {
		r := httptest.NewRequest("GET", "http://public.example"+sample.path, nil)
		r.Header.Set("Upgrade", "websocket")
		r.Header.Set("Origin", sample.origin)
		r.Header.Set("Cookie", "clara_auth=user-1.9999999999999.nonce.signature")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code != sample.status || response.Body.Len() != 0 || string(j.Encode(app.owner.Observe(nil))) != before {
			t.Fatal(sample, response.Code, response.Body.String(), app.owner.Observe(nil))
		}
	}
}

func TestExpectedProfileGuardsDoNotGrantIdentityOrWriteAnotherProfile(t *testing.T) {
	app, handler := authFixture(t)
	login := nativeRequest(handler, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	cookie := responseCookie(login)
	writes := 0
	protected := app.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writes++
		w.WriteHeader(http.StatusCreated)
	}))
	for _, entry := range []struct {
		cookie, expected string
		status, writes   int
	}{{"", "user-1", 401, 0}, {cookie, "user-2", 409, 0}, {cookie, "user-1", 201, 1}, {cookie, "", 201, 2}} {
		request := httptest.NewRequest("POST", "http://public.example/api/playbooks", strings.NewReader(`{"name":"Fixture"}`))
		request.Header.Set("Cookie", entry.cookie)
		request.Header.Set("X-Clara-Expected-User", entry.expected)
		response := httptest.NewRecorder()
		protected.ServeHTTP(response, request)
		if response.Code != entry.status || writes != entry.writes {
			t.Fatalf("expected profile admission: %d, writes %d, %s", response.Code, writes, response.Body.String())
		}
	}
	stale := nativeRequest(handler, "PUT", "/api/users/me", `{"expectedUserId":"user-2","label":"Wrong","pin":"1234"}`, cookie)
	if stale.Code != 409 {
		t.Fatal(stale.Code, stale.Body.String())
	}
	current := nativeRequest(handler, "GET", "/api/users/me", "", cookie)
	if !strings.Contains(current.Body.String(), `"label":"John"`) {
		t.Fatal("stale write changed profile", current.Body.String())
	}
	for _, body := range []string{`{"expectedUserId":"user-1","label":"John"}`, `{"label":"John"}`} {
		saved := nativeRequest(handler, "PUT", "/api/users/me", body, cookie)
		if saved.Code != 200 {
			t.Fatal(saved.Code, saved.Body.String())
		}
	}
}
