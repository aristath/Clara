package core

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestApplicationPathsMatchActualNodeAndHonoCapture(t *testing.T) {
	var fixture struct {
		Cases []struct{ Path, Expected string }
	}
	data, err := os.ReadFile("testdata/node-paths.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, sample := range fixture.Cases {
		if got := applicationPath(sample.Path); got != sample.Expected {
			t.Errorf("%s: %q != %q", sample.Path, got, sample.Expected)
		}
	}
}
func TestCanonicalAdmissionDoesNotChangeForwardedPathBytes(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(r.RequestURI)) }))
	defer backend.Close()
	request := httptest.NewRequest("GET", "http://public/x/../api/files/a%2Fb?broken=%zz", nil)
	response := httptest.NewRecorder()
	legacy(t, backend, credential(t)).ServeHTTP(response, applicationRequest(request))
	if response.Body.String() != "/x/../api/files/a%2Fb?broken=%zz" {
		t.Fatal(response.Code, response.Body.String())
	}
}
func TestNormalizedPathsCannotBypassAdmissionOrReachOwnerCallbacks(t *testing.T) {
	_, handler := authFixture(t)
	for _, path := range []string{"/x/../api/sessions", "/x/%2e%2e/api/sessions"} {
		if response := nativeRequest(handler, "GET", path, "", ""); response.Code != 401 {
			t.Fatal("normalized protected path admitted", path, response.Code)
		}
	}
	for _, path := range []string{"/x/../_clara/effects", "/x/%2e%2e/_clara/effects"} {
		if response := nativeRequest(handler, "POST", path, `{"action":"seedSoul","userId":"user-1"}`, ""); response.Code != 403 {
			t.Fatal("normalized private callback admitted", path, response.Code)
		}
	}
	// Even a path only normalized by Node after forwarding cannot gain direct-owner
	// intent: ordinary forwarding strips the owner marker while adding provenance.
	var owner bool
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		owner = r.Header.Get(ProxyOwnerHeader) == "1"
		w.WriteHeader(204)
	}))
	defer backend.Close()
	request := httptest.NewRequest("POST", "http://public/x/../_clara/effects", strings.NewReader("{}"))
	request.Header.Set(ProxyOwnerHeader, "1")
	legacy(t, backend, credential(t)).ServeHTTP(httptest.NewRecorder(), request)
	if owner {
		t.Fatal("public forwarding retained direct-owner intent")
	}
}
