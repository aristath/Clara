package core

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	auth "github.com/aristath/go-auth"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPrivateSocketPreservesActiveAndForeignPathsAndRecoversDeadOwner(t *testing.T) {
	path := filepath.Join(t.TempDir(), "owner.sock")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ListenOwnerSocket(path); err == nil {
		t.Fatal("replaced foreign file")
	}
	if data, _ := os.ReadFile(path); string(data) != "keep" {
		t.Fatal("changed foreign file")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	predecessor, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	predecessor.SetUnlinkOnClose(false)
	if _, err := ListenOwnerSocket(path); err == nil {
		t.Fatal("replaced active owner")
	}
	predecessor.Close()
	listener, err := ListenOwnerSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("private socket permissions", info, err)
	}
	listener.Close()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("closed socket not removed", err)
	}
	listener, err = ListenOwnerSocket(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	listener.Close()
	if data, _ := os.ReadFile(path); string(data) != "replacement" {
		t.Fatal("close deleted replacement file")
	}
}

func TestPrivateOwnerTransportIsIndependentOfPublicCredentials(t *testing.T) {
	root := t.TempDir()
	owner := NewAuthApplication(root, "user-1", filepath.Join(root, "missing-credential.json"), &url.URL{Scheme: "unix", Path: "unused"})
	defer owner.Close()
	listener, err := ListenOwnerSocket(filepath.Join(root, "core.sock"))
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer("", owner.Handler(http.NotFoundHandler()))
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	defer func() { server.Close(); <-done }()
	client := auth.NewClient(listener.Addr().String())
	reply, err := client.Request(context.Background(), j.New("op", "profiles"))
	if err != nil || reply.Has("error") {
		t.Fatal("private owner depended on application service key", reply, err)
	}
	// An ordinary local service token is never sufficient, even on real loopback.
	public := httptest.NewServer(server.Handler)
	defer public.Close()
	request, _ := http.NewRequest("POST", public.URL+"/_clara/auth", strings.NewReader(`{"op":"profiles"}`))
	request.Header.Set(ProxyOwnerHeader, "1")
	request.Header.Set(ProxyTokenHeader, "fixture-key")
	response, err := public.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, response.Body)
	response.Body.Close()
	if response.StatusCode != 403 {
		t.Fatal("TCP acquired owner authority", response.StatusCode)
	}
	privateClient := &http.Client{Transport: socketTransport(listener.Addr().String())}
	response, err = privateClient.Post("http://core/_clara/auth", "application/json", strings.NewReader(`{"op":"profiles"}`))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 403 {
		t.Fatal("ordinary socket proxy request acquired owner intent", response.StatusCode)
	}
	endpoint := &url.URL{Scheme: "unix", Path: listener.Addr().String()}
	foreign := context.WithValue(t.Context(), ownerParentKey{}, os.Getpid())
	response, err = openOwnerJSON(foreign, endpoint, "", "/_clara/connections", j.New("command", "pause", "application", true))
	if err == nil {
		response.Body.Close()
		t.Fatal("Launcher controlled an application belonging to another parent")
	}
	owned := context.WithValue(t.Context(), ownerParentKey{}, os.Getppid())
	response, err = openOwnerJSON(owned, endpoint, "", "/_clara/connections", j.New("command", "state"))
	state, err := ownerJSONReply(response, err)
	if err != nil || obj(state).Get("paused") == true || obj(state).Get("applicationPaused") == true {
		t.Fatal("Rejected launcher changed another application's admission", state, err)
	}
}

func TestOwnerProcessUsesActualUnixPeerAndIgnoresForgedAssertions(t *testing.T) {
	listener, err := ListenOwnerSocket(filepath.Join(t.TempDir(), "peer.sock"))
	if err != nil {
		t.Fatal(err)
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, OwnerProcess(r)) })
	server := NewServer("", handler)
	go server.Serve(listener)
	defer server.Close()
	client := &http.Client{Transport: socketTransport(listener.Addr().String())}
	request, _ := http.NewRequest("GET", "http://owner/", nil)
	request.Header.Set(ProxyOwnerHeader, "1")
	request.Header.Set("X-Clara-Proxy-Process", "1:forged")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(data) != storage.WriterIdentity(os.Getpid()) {
		t.Fatal("peer PID/start identity mismatch", string(data))
	}
	request.Header.Del(ProxyOwnerHeader)
	response, err = client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	data, _ = io.ReadAll(response.Body)
	response.Body.Close()
	if len(data) != 0 {
		t.Fatal("ordinary proxy acquired owner process identity")
	}
	public := httptest.NewServer(server.Handler)
	defer public.Close()
	request, _ = http.NewRequest("GET", public.URL, nil)
	request.Header.Set(ProxyOwnerHeader, "1")
	request.Header.Set("X-Clara-Proxy-Process", storage.WriterIdentity(os.Getpid()))
	response, err = public.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	data, _ = io.ReadAll(response.Body)
	response.Body.Close()
	if len(data) != 0 {
		t.Fatal("TCP supplied a process identity")
	}
}
