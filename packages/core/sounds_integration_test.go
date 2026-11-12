package core

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aristath/Clara/packages/core/domains"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeSoundRoutesKeepAuthenticationProfileGuardsAndRecordingRanges(t *testing.T) {
	root, appRoot := t.TempDir(), t.TempDir()
	library := filepath.Join(appRoot, "data/female-sounds/expressions")
	if err := os.MkdirAll(library, 0700); err != nil {
		t.Fatal(err)
	}
	sample, err := os.ReadFile("../../data/female-sounds/expressions/v1-laugh-short-01.opus")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(library, "v1-laugh-short-01.opus"), sample, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir()) // No Node, audio service or model process is available.
	provider := domains.NewExecutionProvider(root, nil)
	listener, err := ListenOwnerSocket(filepath.Join(root, ExecutionSocketName))
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer("", ExecutionHandler(provider))
	go server.Serve(listener)
	t.Cleanup(func() {
		server.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		value, _ := j.Decode(data)
		action := obj(value).Get("action")
		if r.URL.Path != "/_clara/effects" || action != "mobileState" && action != "seedSoul" {
			t.Error("native sound route attempted legacy execution", r.URL.Path, action)
			http.Error(w, "unexpected legacy request", 500)
			return
		}
		authJSON(w, 200, j.New("value", j.New("enabled", false)))
	}))
	defer legacy.Close()
	upstream, _ := url.Parse(legacy.URL)
	execution := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	app := NewApplication(root, appRoot, "user-1", credential(t), upstream, execution)
	t.Cleanup(app.Close)
	if reply := app.authentication.owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "user-1", "label", "John"), j.New("id", "user-2", "label", "Mary")})); reply.Has("error") {
		t.Fatal(reply)
	}
	cookies := map[string]string{}
	for _, user := range []string{"user-1", "user-2"} {
		login := nativeRequest(app, "POST", "/api/auth/login", `{"userId":"`+user+`","pin":"0000"}`, "")
		if login.Code != 200 {
			t.Fatal(login.Code, login.Body.String())
		}
		cookies[user] = responseCookie(login)
	}
	for _, path := range []string{"/api/audio/sounds", "/api/audio/breathing", "/api/audio/sounds/recording?id=expressions/v1-laugh-short-01.opus"} {
		if reply := nativeRequest(app, "GET", path, "", ""); reply.Code != 401 {
			t.Fatal("anonymous sound access admitted", path, reply.Code)
		}
	}
	loaded := nativeRequest(app, "GET", "/api/audio/sounds", "", cookies["user-1"])
	value, err := j.Decode(loaded.Body.Bytes())
	if err != nil || loaded.Code != 200 {
		t.Fatal(loaded.Code, loaded.Body.String(), err)
	}
	catalog := obj(value)
	obj(catalog.Get("recordings").([]any)[0]).Merge(j.New("name", "user-1-only", "enabled", true))
	saved := nativeRequest(app, "PUT", "/api/audio/sounds", string(j.Encode(catalog)), cookies["user-1"])
	if saved.Code != 200 {
		t.Fatal(saved.Code, saved.Body.String())
	}
	path := filepath.Join(root, "users/user-1/sound-library.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("PUT", "http://public.example/api/audio/sounds", strings.NewReader(`{}`))
	request.RemoteAddr = "192.0.2.1:5555"
	request.Header.Set("Cookie", cookies["user-1"])
	request.Header.Set("X-Clara-Expected-User", "user-2")
	denied := httptest.NewRecorder()
	app.ServeHTTP(denied, request)
	if denied.Code != 409 {
		t.Fatal("stale selected profile admitted a catalog save", denied.Code, denied.Body.String())
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("rejected profile guard changed saved catalog", err)
	}
	other := nativeRequest(app, "GET", "/api/audio/sounds?user=user-1", "", cookies["user-2"])
	if other.Code != 200 || strings.Contains(other.Body.String(), "user-1-only") {
		t.Fatal("catalog crossed the authenticated profile", other.Code, other.Body.String())
	}
	request = httptest.NewRequest("GET", "http://public.example/api/audio/sounds/recording?id=expressions/v1-laugh-short-01.opus", nil)
	request.RemoteAddr = "192.0.2.1:5555"
	request.Header.Set("Cookie", cookies["user-1"])
	request.Header.Set("Range", "bytes=0-3")
	stream := httptest.NewRecorder()
	app.ServeHTTP(stream, request)
	if stream.Code != 206 || !bytes.Equal(stream.Body.Bytes(), sample[:4]) || stream.Header().Get("Content-Type") != "audio/ogg; codecs=opus" {
		t.Fatal("recording range contract changed", stream.Code, stream.Header())
	}
	archive := filepath.Join(root, "users/user-1/breathing-presets")
	if err := os.MkdirAll(archive, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(archive, "calm.wav"), []byte("private audio"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := nativeRequest(app, "GET", "/api/media/breathing:calm.wav", "", cookies["user-2"]); reply.Code != 404 {
		t.Fatal("archived media crossed profiles", reply.Code, reply.Body.String())
	}
	if reply := nativeRequest(app, "GET", "/api/media/breathing:calm.wav", "", cookies["user-1"]); reply.Code != 200 || reply.Body.String() != "private audio" {
		t.Fatal("owner could not read archived media", reply.Code, reply.Body.String())
	}
}
