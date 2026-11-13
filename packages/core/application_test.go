package core

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestApplicationCompositionUsesNativeDomainsAndTrustedProfileContext(t *testing.T) {
	var forwarded, applied atomic.Int32
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_clara/effects" {
			forwarded.Add(1)
			w.WriteHeader(502)
			return
		}
		data, _ := io.ReadAll(r.Body)
		value, _ := j.Decode(data)
		args := obj(obj(value).Get("args"))
		if obj(value).Get("action") == "contextProvider" && args.Get("provider") == "mcp-pool" && args.Get("operation") == "reconcile" {
			applied.Add(1)
			if obj(value).Get("userId") != "user-1" {
				t.Error("settings callback lost its authenticated profile")
			}
		}
		authJSON(w, 200, j.New("value", nil))
	}))
	defer legacy.Close()
	upstream, _ := url.Parse(legacy.URL)
	root, appRoot := t.TempDir(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(appRoot, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appRoot, "data/audio.json"), []byte(`{"baseURL":"http://fixture","model":"fixture","streamingBaseURLs":["http://fixture"]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appRoot, "data/runtime.json"), []byte(`{"services":{"ttsBaseUrl":"http://fixture"},"media":{"ttsTimeoutMs":5000},"audio":{"wakeRoot":"wake"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	// Configured folders may have reserved URI characters even though new IDs
	// use slugs. The browser encodes each dynamic segment exactly once.
	playbookID := "notes+folder%26"
	folder := filepath.Join(root, "playbooks", playbookID)
	if err := os.MkdirAll(folder, 0700); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"playbook.json": `{"name":"Notes"}`, "playbook.js": "// Notes", "notes.txt": "Original"} {
		if err := os.WriteFile(filepath.Join(folder, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	application := NewApplication(root, appRoot, "user-1", credential(t), upstream)
	defer application.Close()
	if reply := application.authentication.owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "user-1", "label", "John")})); reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	login := nativeRequest(application, "POST", "/api/auth/login", `{"userId":"user-1","pin":"0000"}`, "")
	if login.Code != 200 {
		t.Fatal(login.Code, login.Body.String())
	}
	cookie := responseCookie(login)
	filePath := "/api/playbooks/" + url.QueryEscape(playbookID) + "/files/notes.txt"
	content := "Original"
	for _, method := range []string{"GET", "PUT", "GET", "DELETE"} {
		body := ""
		if method == "PUT" {
			body = `{"content":"Saved α🐾"}`
		}
		response := nativeRequest(application, method, filePath, body, cookie)
		if response.Code != 200 {
			t.Fatal("Encoded playbook folder lost its native file contract", method, response.Code, response.Body.String())
		}
		if method == "GET" {
			value, err := j.Decode(response.Body.Bytes())
			if err != nil || obj(value).Get("content") != content {
				t.Fatal("Read did not return the original folder's content", response.Body.String(), err)
			}
		}
		if method == "PUT" {
			content = "Saved α🐾"
			data, err := os.ReadFile(filepath.Join(folder, "notes.txt"))
			if err != nil || string(data) != "Saved α🐾" {
				t.Fatal("Write did not reach the original canonical folder", string(data), err)
			}
		}
	}
	if _, err := os.Stat(filepath.Join(folder, "notes.txt")); !os.IsNotExist(err) {
		t.Fatal("Deletion did not reach the original canonical folder", err)
	}
	saved := nativeRequest(application, "POST", "/api/settings/device", `{"llmBaseUrl":"http://fixture","llmApiKey":"","defaultModel":"chosen","mcpServers":[]}`, cookie)
	if saved.Code != 200 || applied.Load() != 1 {
		t.Fatal(saved.Code, saved.Body.String(), applied.Load())
	}
	read := nativeRequest(application, "GET", "/api/settings", "", cookie)
	value, _ := j.Decode(read.Body.Bytes())
	if read.Code != 200 || obj(value).Get("defaultModel") != "chosen" {
		t.Fatal(read.Code, read.Body.String())
	}
	if anonymous := nativeRequest(application, "GET", "/api/settings", "", ""); anonymous.Code != 401 {
		t.Fatal("domain bypassed authentication", anonymous.Code)
	}
	if encoded := nativeRequest(application, "GET", "/api%2Fsettings", "", cookie); encoded.Code != 404 || forwarded.Load() != 0 {
		t.Fatal("encoded fixed prefix became a native settings route", encoded.Code, forwarded.Load())
	}
	private, err := ListenOwnerSocket(filepath.Join(root, OwnerSocketName))
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer("", application)
	defer server.Close()
	go server.Serve(private)
	client := &http.Client{Transport: socketTransport(filepath.Join(root, OwnerSocketName))}
	input := j.New("domain", "scratchpad", "op", "write", "callId", "native", "user", "user-1", "path", "notes", "content", "once", "mode", "append")
	for range 2 {
		r, err := http.NewRequest("POST", "http://owner/_clara/domains", bytes.NewReader(j.Encode(input)))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set(ProxyOwnerHeader, "1")
		response, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(response.Body)
		response.Body.Close()
		value, _ := j.Decode(data)
		reply := obj(obj(value).Get("value"))
		if response.StatusCode != 200 || reply == nil || reply.Has("error") {
			t.Fatal(response.StatusCode, string(data))
		}
		if next := obj(reply.Get("next")); next != nil {
			if next.Get("consumer") == "" {
				t.Fatal("real Unix caller identity missing from retained write")
			}
			input = next
		}
	}
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/ari/notes"))
	if err != nil || string(data) != "once" || forwarded.Load() != 0 {
		t.Fatalf("native domain dispatch failed or fell through: %q %v, forwarded %d", data, err, forwarded.Load())
	}
}
