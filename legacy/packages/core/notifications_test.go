package core

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func notificationApplication(t *testing.T) (*Application, string) {
	t.Helper()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	var mu sync.Mutex
	observations := map[string]any{}
	effects := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		value, _ := j.Decode(data)
		q := obj(value)
		mu.Lock()
		defer mu.Unlock()
		switch q.Get("action") {
		case "authObservations":
			if state := obj(q.Get("args")).Get("state"); state != nil {
				observations["authObservations"] = state
			}
			authJSON(w, 200, j.New("value", observations["authObservations"]))
		case "domainObservations":
			if state := obj(q.Get("args")); state != nil {
				known := obj(observations["domainObservations"])
				if known == nil {
					known = j.New()
				}
				observations["domainObservations"] = known.Merge(state)
			}
			authJSON(w, 200, j.New("value", observations["domainObservations"]))
		case "seedSoul":
			authJSON(w, 200, j.New("value", nil))
		default:
			t.Errorf("notification escaped its Go owner: %v", q.Get("action"))
			authJSON(w, 500, j.New("error", "Unexpected effect"))
		}
	}))
	t.Cleanup(effects.Close)
	upstream, _ := url.Parse(effects.URL)
	root := t.TempDir()
	// No Firebase config exists in this disposable app root. Even if the
	// operator has credentials, this fixture cannot reach the real provider.
	a := NewApplication(root, filepath.Join(root, "application"), "user-1", credential(t), upstream)
	t.Cleanup(a.Close)
	a.authentication.mobile.server = NewServer("", nil)
	a.authentication.mobile.host = "paired.example"
	a.authentication.mobile.port = 44444
	if reply := a.authentication.owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "user-1", "label", "John"), j.New("id", "user-2", "label", "Mary")})); reply.Has("error") {
		t.Fatal(reply)
	}
	for _, user := range []string{"user-1", "user-2"} {
		if reply := a.authentication.owner.Call("ensureUserDir", j.New("user", user)); reply.Has("error") {
			t.Fatal(reply)
		}
	}
	return a, root
}

func TestNotificationHTTPProfileTransfersBindingsAndNativeLogout(t *testing.T) {
	a, root := notificationApplication(t)
	cookie := responseCookie(nativeRequest(a, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	input := `{"id":"installation_test_1234","fid":"firebase_installation_1","platform":"web","userId":"user-1"}`
	registered := nativeRequest(a, "POST", "/api/push/subscriptions", input, cookie)
	if registered.Code != 200 {
		t.Fatal(registered.Code, registered.Body.String())
	}
	row := decodeAuth(t, registered)
	statusPath := "/api/push/subscriptions?id=" + row.Get("id").(string) + "&binding=" + row.Get("binding").(string)
	if active := decodeAuth(t, nativeRequest(a, "GET", statusPath, "", cookie)).Get("active"); active != true {
		t.Fatal("registered browser inactive", active)
	}
	other := responseCookie(nativeRequest(a, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	if remove := nativeRequest(a, "DELETE", "/api/push/subscriptions", `{"id":"installation_test_1234"}`, other); remove.Code != 200 {
		t.Fatal(remove.Body.String())
	}
	if active := decodeAuth(t, nativeRequest(a, "GET", statusPath, "", cookie)).Get("active"); active != true {
		t.Fatal("another browser removed subscription")
	}
	user2 := responseCookie(nativeRequest(a, "POST", "/api/auth/login", `{"userId":"user-2","pin":"0000"}`, ""))
	transferred := nativeRequest(a, "POST", "/api/push/subscriptions", `{"id":"installation_test_1234","fid":"firebase_installation_1","platform":"web","userId":"user-2"}`, user2)
	if transferred.Code != 200 {
		t.Fatal(transferred.Code, transferred.Body.String())
	}
	data, err := os.ReadFile(filepath.Join(root, "users/user-1/push.json"))
	if err != nil || string(data) != "[]\n" {
		t.Fatal("old owner retained subscription", string(data), err)
	}
	if logout := nativeRequest(a, "POST", "/api/auth/logout", "{}", user2); logout.Code != 200 {
		t.Fatal(logout.Code, logout.Body.String())
	}
	data, err = os.ReadFile(filepath.Join(root, "users/user-2/push.json"))
	if err != nil || string(data) != "[]\n" {
		t.Fatal("logout left browser subscription", string(data), err)
	}
	// A damaged push registry must never prevent signing out or be overwritten.
	path := filepath.Join(root, "users/user-1/push.json")
	if err := os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if logout := nativeRequest(a, "POST", "/api/auth/logout", "{}", cookie); logout.Code != 200 {
		t.Fatal(logout.Code, logout.Body.String())
	}
	data, _ = os.ReadFile(path)
	if string(data) != "damaged" {
		t.Fatal("logout discarded damaged registry")
	}
}

func TestNotificationHTTPPairedAndroidAndRevocation(t *testing.T) {
	a, _ := notificationApplication(t)
	desktop := responseCookie(nativeRequest(a, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	input := `{"id":"installation_test_1234","fid":"firebase_installation_1","platform":"android"}`
	if response := nativeRequest(a, "POST", "/api/push/subscriptions", input, desktop); response.Code != 403 {
		t.Fatal(response.Code, response.Body.String())
	}
	proof, _ := nativeDeviceProof(t, a, nativeRequest(a, "GET", "/api/mobile/qr", "", desktop))
	handoff := decodeAuth(t, proof).Get("handoff").(string)
	paired := responseCookie(nativeRequest(a, "POST", "/api/mobile/session", "handoff="+handoff, ""))
	registered := nativeRequest(a, "POST", "/api/push/subscriptions", input, paired)
	if registered.Code != 200 {
		t.Fatal(registered.Code, registered.Body.String())
	}
	row := decodeAuth(t, registered)
	path := "/api/push/subscriptions?id=" + row.Get("id").(string) + "&binding=" + row.Get("binding").(string)
	if response := nativeRequest(a, "GET", path, "", paired); response.Code != 200 || decodeAuth(t, response).Get("active") != true {
		t.Fatal(response.Code, response.Body.String())
	}
	devices := decodeAuth(t, nativeRequest(a, "GET", "/api/mobile/devices", "", desktop)).Get("devices").([]any)
	id := obj(devices[0]).Get("id")
	if revoked := nativeRequest(a, "POST", "/api/mobile/devices/"+decimal(id)+"/revoke", "{}", desktop); revoked.Code != 200 {
		t.Fatal(revoked.Body.String())
	}
	if response := nativeRequest(a, "GET", path, "", paired); response.Code != 401 {
		t.Fatal("revoked device still authenticated", response.Code, response.Body.String())
	}
}

func TestNotificationApplicationReplacementPreservesUnavailableRegistry(t *testing.T) {
	a, root := notificationApplication(t)
	cookie := responseCookie(nativeRequest(a, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, ""))
	registered := nativeRequest(a, "POST", "/api/push/subscriptions", `{"id":"installation_test_1234","fid":"firebase_installation_1","platform":"web","userId":"user-1"}`, cookie)
	if registered.Code != 200 {
		t.Fatal(registered.Code, registered.Body.String())
	}
	row := decodeAuth(t, registered)
	path := "/api/push/subscriptions?id=" + row.Get("id").(string) + "&binding=" + row.Get("binding").(string)
	registry := filepath.Join(root, "users/user-1/push.json")
	if err := os.Rename(registry, registry+".retained"); err != nil {
		t.Fatal(err)
	}
	a.Close()
	replacement := NewApplication(root, filepath.Join(root, "application"), "user-1", a.authentication.credentialPath, a.authentication.execution)
	defer replacement.Close()
	if response := nativeRequest(replacement, "GET", path, "", cookie); response.Code != 500 && response.Code != 503 {
		t.Fatal("replacement treated missing known registry as empty", response.Code, response.Body.String())
	}
	if _, err := os.Stat(registry); !os.IsNotExist(err) {
		t.Fatal("registry was recreated", err)
	}
	if err := os.Rename(registry+".retained", registry); err != nil {
		t.Fatal(err)
	}
	if response := nativeRequest(replacement, "GET", path, "", cookie); response.Code != 200 || decodeAuth(t, response).Get("active") != true {
		t.Fatal("restored registry did not recover", response.Code, response.Body.String())
	}
}
