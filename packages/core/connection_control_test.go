package core

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

func TestConnectionPauseKeepsExistingSessionsAndWaitsForRealDisconnects(t *testing.T) {
	private, err := ListenOwnerSocket(filepath.Join(t.TempDir(), "owner.sock"))
	if err != nil {
		t.Fatal(err)
	}
	public, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := NewServer("", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		stop := context.AfterFunc(r.Context(), func() { ws.Close() })
		defer stop()
		for {
			kind, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if ws.WriteMessage(kind, data) != nil {
				return
			}
		}
	}))
	go server.Serve(private)
	go server.Serve(public)
	defer server.Close()
	owner := &url.URL{Scheme: "unix", Path: private.Addr().String()}
	control := func(command string) *j.Object {
		t.Helper()
		response, err := openOwnerJSON(t.Context(), owner, "", "/_clara/connections", j.New("command", command))
		value, err := ownerJSONReply(response, err)
		if err != nil {
			t.Fatal(err)
		}
		return obj(value)
	}
	base := "ws://" + public.Addr().String() + "/api/terminal/ws"
	ws, _, err := websocket.DefaultDialer.Dial(base, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	if state := control("pause"); state.Get("paused") != true || state.Get("terminal") != float64(1) {
		t.Fatal(state)
	}
	if err := ws.WriteMessage(websocket.TextMessage, []byte("still running")); err != nil {
		t.Fatal(err)
	}
	if _, data, err := ws.ReadMessage(); err != nil || string(data) != "still running" {
		t.Fatal(string(data), err)
	}
	if extra, response, err := websocket.DefaultDialer.Dial(base, nil); err == nil {
		extra.Close()
		t.Fatal("Paused server admitted a new session")
	} else if response == nil || response.StatusCode != 503 {
		t.Fatal(response, err)
	}
	request, _ := http.NewRequest("POST", "http://"+public.Addr().String()+"/_clara/connections", strings.NewReader(`{"command":"resume"}`))
	request.Header.Set(ProxyOwnerHeader, "1")
	request.Header.Set(ProxyTokenHeader, "public-token")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 403 {
		t.Fatal("Public caller controlled connection admission", response.StatusCode)
	}
	ws.Close()
	deadline := time.Now().Add(3 * time.Second)
	for control("state").Get("terminal") != float64(0) {
		if time.Now().After(deadline) {
			t.Fatal("Closed session remained active")
		}
		time.Sleep(time.Millisecond)
	}
	if state := control("resume"); state.Get("paused") != false {
		t.Fatal(state)
	}
	ws, _, err = websocket.DefaultDialer.Dial(base, nil)
	if err != nil {
		t.Fatal("Resumed server rejected a session", err)
	}
	ws.Close()
}
