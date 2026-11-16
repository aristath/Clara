package core

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aristath/Clara/packages/core/domains"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func configureFixture(t *testing.T) (string, string) {
	t.Helper()
	root, appRoot := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(appRoot, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{"calendar.json": `{"sync":{"server":"evolution"}}`} {
		if err := os.WriteFile(filepath.Join(appRoot, "data", name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return root, appRoot
}
func configuredRecord(t *testing.T, root string) *j.Object {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, "shared/settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return value.(*j.Object)
}
func TestConfigureOfflineUsesOneOwnerAndPreservesExistingServerFields(t *testing.T) {
	root, appRoot := configureFixture(t)
	if err := Configure(context.Background(), root, appRoot, "songya", "relative", appRoot); err != nil {
		t.Fatal(err)
	}
	first := configuredRecord(t, root)
	first.Set("future", false)
	server := first.Get("mcpServers").([]any)[0].(*j.Object)
	server.Set("disabled", true)
	server.Set("timeoutMs", float64(987654))
	if err := os.WriteFile(filepath.Join(root, "shared/settings.json"), j.Encode(first), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Configure(context.Background(), root, appRoot, "songya", "", t.TempDir()); err != nil {
		t.Fatal(err)
	}
	record := configuredRecord(t, root)
	servers := record.Get("mcpServers").([]any)
	if len(servers) != 1 || record.Get("future") != false {
		t.Fatal(string(j.Encode(record)))
	}
	server = servers[0].(*j.Object)
	if server.Get("disabled") != true || server.Get("timeoutMs") != float64(987654) || server.Get("command") != filepath.Join(appRoot, ".bin/songya-mcp") || string(j.Encode(server.Get("args"))) != string(j.Encode([]any{"--store", filepath.Join(appRoot, "relative")})) {
		t.Fatal(string(j.Encode(server)))
	}
}
func TestConfigureCalendarPreservesFlatpakHostPrefixAndFailedEdits(t *testing.T) {
	for _, command := range []string{"/usr/bin/python", "/usr/bin/flatpak-spawn"} {
		t.Run(filepath.Base(command), func(t *testing.T) {
			root, appRoot := configureFixture(t)
			if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
				t.Fatal(err)
			}
			initial := j.New("future", "keep", "mcpServers", []any{j.New("name", "evolution", "transport", "stdio", "command", command, "args", []any{"--host", "--watch-bus", "old-python", "old-script"}, "disabled", true)})
			if err := os.WriteFile(filepath.Join(root, "shared/settings.json"), j.Encode(initial), 0600); err != nil {
				t.Fatal(err)
			}
			if err := Configure(context.Background(), root, appRoot, "calendar-sync", "relative", appRoot); err == nil {
				t.Fatal("unusable executable replaced configuration")
			}
			if string(j.Encode(configuredRecord(t, root))) != string(j.Encode(initial)) {
				t.Fatal("failed edit changed configuration")
			}
			if err := Configure(context.Background(), root, appRoot, "calendar-sync", "/selected/python", appRoot); err != nil {
				t.Fatal(err)
			}
			record := configuredRecord(t, root)
			server := record.Get("mcpServers").([]any)[0].(*j.Object)
			wantCommand := "/selected/python"
			args := []any{filepath.Join(appRoot, "scripts/evolution-calendar-mcp.py")}
			if filepath.Base(command) == "flatpak-spawn" {
				wantCommand = command
				args = []any{"--host", "--watch-bus", "/selected/python", filepath.Join(appRoot, "scripts/evolution-calendar-mcp.py")}
			}
			if record.Get("future") != "keep" || server.Get("disabled") != true || server.Get("command") != wantCommand || string(j.Encode(server.Get("args"))) != string(j.Encode(args)) {
				t.Fatal(string(j.Encode(record)))
			}
		})
	}
}
func TestConfigureUsesRunningOwnerAndNeverFallsBackAfterLostReply(t *testing.T) {
	root, appRoot := configureFixture(t)
	claim, err := storage.TryLockDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	defer claim.Close()
	h := domains.New(root, appRoot, "user-1", nil)
	defer h.Close()
	var calls atomic.Int32
	var loseReply atomic.Bool
	server := NewServer("", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if !IsOwnerRequest(r, "") {
			t.Error("configuration bypassed private authorization")
		}
		if loseReply.Load() {
			// The same owner accepts the edit before its HTTP reply disappears.
			var value map[string]any
			if err := json.NewDecoder(r.Body).Decode(&value); err != nil {
				t.Error(err)
			}
			input := j.New()
			for key, item := range value {
				input.Set(key, item)
			}
			if reply := h.Configure(r.Context(), input); reply.Get("error") != nil {
				t.Error(reply.Get("error"))
			}
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
		} else {
			h.Serve(w, r, "", true)
		}
	}))
	listener, err := ListenOwnerSocket(filepath.Join(root, OwnerSocketName))
	if err != nil {
		t.Fatal(err)
	}
	go server.Serve(listener)
	defer server.Close()
	if err := Configure(context.Background(), root, appRoot, "songya", "first", appRoot); err != nil {
		t.Fatal(err)
	}
	loseReply.Store(true)
	if err := Configure(context.Background(), root, appRoot, "songya", "second", appRoot); err == nil || !strings.Contains(err.Error(), "unconfirmed") {
		t.Fatalf("lost reply was treated as success: %v", err)
	}
	if calls.Load() != 2 {
		t.Fatalf("configuration was replayed: %d requests", calls.Load())
	}
	servers := configuredRecord(t, root).Get("mcpServers").([]any)
	if len(servers) != 1 || string(j.Encode(servers[0].(*j.Object).Get("args"))) != string(j.Encode([]any{"--store", filepath.Join(appRoot, "second")})) {
		t.Fatal(servers)
	}
}

func TestConfigureDoesNotBypassSurvivingExecutionHostWhileCoreRecovers(t *testing.T) {
	root, appRoot := configureFixture(t)
	listener, err := net.Listen("unix", filepath.Join(root, ExecutionSocketName))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := Configure(context.Background(), root, appRoot, "songya", "new", appRoot); err == nil || !strings.Contains(err.Error(), "let Go Core recover") {
		t.Fatalf("surviving execution state was bypassed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "shared/settings.json")); !os.IsNotExist(err) {
		t.Fatal("offline writer created configuration", err)
	}
}
