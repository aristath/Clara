package conversations

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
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

func TestFirebaseMatchesCapturedProviderWireAndErrors(t *testing.T) {
	data, err := os.ReadFile("testdata/firebase-provider-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(value)
	row := New("id", "endpoint", "fid", "fixture_firebase_installation", "binding", "fixture-session")
	for i, value := range arr(fixture.Get("calls")) {
		platform := "web"
		if i == 0 {
			platform = "android"
		}
		row.Set("platform", platform)
		actual := New("message", firebaseMessage(row, 3))
		if !j.DeepEqual(actual, obj(value).Get("body")) {
			t.Fatalf("wire request %s != %s", Encode(actual), Encode(obj(value).Get("body")))
		}
	}
	for _, value := range arr(fixture.Get("errors")) {
		expected := obj(value)
		if got := firebaseError(400, expected.Get("body")); got != expected.Get("code") {
			t.Fatalf("provider error %s: %s != %v", Encode(expected.Get("body")), got, expected.Get("code"))
		}
	}
}

type firebaseTestTransport struct{ target *url.URL }

func (f firebaseTestTransport) RoundTrip(q *http.Request) (*http.Response, error) {
	request := q.Clone(q.Context())
	u := *request.URL
	if u.Host == "fcm.googleapis.com" || u.Host == "oauth2.googleapis.com" {
		u.Scheme = f.target.Scheme
		u.Host = f.target.Host
	}
	request.URL = &u
	return http.DefaultTransport.RoundTrip(request)
}
func TestFirebaseAuthenticatesCachesTokenAndRetriesUnavailable(t *testing.T) {
	for _, failure := range []string{"unavailable", "lost-reply"} {
		t.Run(failure, func(t *testing.T) {
			root := t.TempDir()
			credentialPath := filepath.Join(root, "service-account.json")
			configPath := filepath.Join(root, "firebase.json")
			key, err := rsa.GenerateKey(rand.Reader, 2048)
			if err != nil {
				t.Fatal(err)
			}
			var mu sync.Mutex
			tokens, sends := 0, 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				mu.Lock()
				defer mu.Unlock()
				if q.URL.Path == "/token" {
					tokens++
					if err := q.ParseForm(); err != nil {
						t.Error(err)
					}
					if q.Form.Get("assertion") == "" || q.Form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
						t.Error("missing service-account assertion")
					}
					io.WriteString(w, `{"access_token":"fixture-access-token","expires_in":3600,"token_type":"Bearer"}`)
					return
				}
				sends++
				if sends == 3 {
					w.Header().Set("Content-Type", "text/plain")
				}
				if q.Header.Get("Authorization") != "Bearer fixture-access-token" || q.URL.Path != "/v1/projects/fixture-project/messages:send" {
					t.Error("wrong authenticated provider request")
				}
				var body map[string]any
				if err := json.NewDecoder(q.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				message := body["message"].(map[string]any)
				data := message["data"].(map[string]any)
				id := "1"
				if sends == 3 {
					id = "2"
				}
				if message["fid"] != "fixture_firebase_installation" || data["messageId"] != id || data["tag"] != "clara-"+id {
					t.Error("provider retry changed installation or notification identity")
				}
				if sends == 1 && failure == "lost-reply" {
					conn, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					conn.Close()
					return
				}
				if sends == 1 {
					w.WriteHeader(503)
					io.WriteString(w, `{"error":{"status":"UNAVAILABLE"}}`)
					return
				}
				io.WriteString(w, `{"name":"projects/fixture-project/messages/accepted"}`)
			}))
			defer server.Close()
			account := New("project_id", "fixture-project", "client_email", "fixture@example.invalid", "private_key", string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: mustPKCS8(t, key)})), "token_uri", server.URL+"/token")
			if err := os.WriteFile(credentialPath, Encode(account), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(configPath, Encode(New("web", New("projectId", "fixture-project"))), 0600); err != nil {
				t.Fatal(err)
			}
			target, _ := url.Parse(server.URL)
			sender := firebaseSender{http: &http.Client{Transport: firebaseTestTransport{target}}}
			row := New("id", "endpoint", "fid", "fixture_firebase_installation", "platform", "web", "binding", "session")
			for _, id := range []float64{1, 2} {
				if code := sender.send(configPath, credentialPath, row, id); code != "" {
					t.Fatal(code)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if tokens != 1 || sends != 3 {
				t.Fatalf("token/send calls: %d/%d", tokens, sends)
			}
		})
	}

}
func mustPKCS8(t *testing.T, key *rsa.PrivateKey) []byte {
	t.Helper()
	data, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
