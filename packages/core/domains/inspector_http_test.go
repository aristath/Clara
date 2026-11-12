package domains

import (
	"net/http/httptest"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeInspectorRequiresPrimaryBrowserIdentityAndUsesNativeSettings(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	defer h.Close()
	request := func(method, path, body, browser, effective string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		// Public headers and an effective service profile cannot create a cookie login.
		r.Header.Set("x-clara-user", "user-1")
		r = r.WithContext(WithBrowserUser(r.Context(), browser))
		w := httptest.NewRecorder()
		if !h.Serve(w, r, effective, false) {
			t.Fatal("Inspector route was not native", path)
		}
		return w
	}
	for _, path := range []string{"/api/subconscious/control", "/api/subconscious/sessions", "/api/subconscious/sessions/missing/context"} {
		if w := request("GET", path, "", "", "user-1"); w.Code != 401 {
			t.Fatal("Effective user gained browser inspection", w.Code, w.Body.String())
		}
		if w := request("GET", path, "", "user-2", "user-1"); w.Code != 403 {
			t.Fatal("Nonprimary browser gained inspection", w.Code, w.Body.String())
		}
	}
	for _, enabled := range []bool{false, true} {
		w := request("POST", "/api/subconscious/control", string(j.Encode(j.New("enabled", enabled))), "user-1", "clara")
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil || objectValue(value).Get("enabled") != enabled {
			t.Fatal(value, err)
		}
		if actual := h.setting("user-1", "load-device", nil); actual.Has("error") || objectValue(actual.Get("result")).Get("subconsciousEnabled") != enabled {
			t.Fatal("Control did not update the authoritative settings", actual)
		}
		w = request("GET", "/api/subconscious/control", "", "user-1", "clara")
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if w := request("POST", "/api/subconscious/control", `{"enabled":"false"}`, "user-1", "user-1"); w.Code != 400 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := request("GET", "/api/subconscious/sessions/missing/context?source=live", "", "user-1", "user-1"); w.Code != 400 {
		t.Fatal("Read-only inspector admitted live reconstruction", w.Code, w.Body.String())
	}
}
