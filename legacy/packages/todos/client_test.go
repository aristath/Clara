package todos

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestClientDoesNotReplayUncertainWritesOrInventAnEmptyStore(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer controlled" {
			t.Error("missing authentication")
		}
		calls.Add(1)
		hijacker := w.(http.Hijacker)
		conn, _, err := hijacker.Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		conn.Close()
	}))
	defer server.Close()
	config := filepath.Join(t.TempDir(), "connection.json")
	data, _ := json.Marshal(Config{URL: server.URL, Token: "controlled"})
	if err := os.WriteFile(config, data, 0600); err != nil {
		t.Fatal(err)
	}
	client := NewClient()
	client.ConfigPath = config
	if _, err := client.Run(Object{"op": "create", "input": Object{"title": "Accepted once"}}); err == nil {
		t.Fatal("lost reply reported as success")
	}
	if calls.Load() != 1 {
		t.Fatal("uncertain write was replayed", calls.Load())
	}
	if err := os.Remove(config); err != nil {
		t.Fatal(err)
	}
	if value, err := client.Run(Object{"op": "query"}); err == nil || value != nil {
		t.Fatal("missing connection became an empty store", value, err)
	}
}
func TestClientPreservesTaskAndOpaqueOutboxIDs(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q Object
		if err := json.NewDecoder(r.Body).Decode(&q); err != nil {
			t.Fatal(err)
		}
		if q["op"] == "failed" && q["id"] != "00123" {
			t.Error(q)
		}
		_ = json.NewEncoder(w).Encode(Object{"id": q["id"], "metadata": Object{"id": "007"}})
	}))
	defer server.Close()
	config := filepath.Join(t.TempDir(), "connection.json")
	data, _ := json.Marshal(Config{URL: server.URL, Token: "controlled"})
	_ = os.WriteFile(config, data, 0600)
	client := NewClient()
	client.ConfigPath = config
	for _, op := range []string{"get", "failed"} {
		value, err := client.Run(Object{"op": op, "id": "00123"})
		if err != nil || value.(map[string]any)["metadata"].(map[string]any)["id"] != "007" {
			t.Fatal(value, err)
		}
	}
}
