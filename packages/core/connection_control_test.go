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

func TestApplicationPauseKeepsAcceptedRequestsAndPrivateCallbacks(t *testing.T) {
	private, err := ListenOwnerSocket(filepath.Join(t.TempDir(), "owner.sock"))
	if err != nil {
		t.Fatal(err)
	}
	accepted, release := make(chan struct{}), make(chan struct{})
	server, base := startHost(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/accepted" {
			close(accepted)
			<-release
		}
		w.WriteHeader(204)
	}))
	go server.Serve(private)
	defer private.Close()
	defer close(release)
	finished := make(chan int, 1)
	go func() {
		r, err := http.Get(base + "/accepted")
		if err != nil {
			finished <- 0
			return
		}
		r.Body.Close()
		finished <- r.StatusCode
	}()
	select {
	case <-accepted:
	case <-time.After(time.Second):
		t.Fatal("Request did not reach its accepted handler")
	}
	owner := &url.URL{Scheme: "unix", Path: private.Addr().String()}
	response, err := openOwnerJSON(t.Context(), owner, "", "/_clara/connections", j.New("command", "pause", "application", true))
	state, err := ownerJSONReply(response, err)
	if err != nil || obj(state).Get("applicationPaused") != true {
		t.Fatal(state, err)
	}
	for _, headers := range []bool{false, true} {
		request, _ := http.NewRequest("POST", base+"/new-work", nil)
		if headers {
			request.Header.Set(ProxyOwnerHeader, "1")
			request.Header.Set(ProxyTokenHeader, "forged")
		}
		reply, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		reply.Body.Close()
		if reply.StatusCode != 503 {
			t.Fatal("New public work bypassed shutdown admission", reply.StatusCode)
		}
	}
	callback, err := openOwnerJSON(t.Context(), owner, "", "/accepted-owner-callback", j.New())
	if err != nil {
		t.Fatal(err)
	}
	callback.Body.Close()
	if callback.StatusCode != 204 {
		t.Fatal("Shutdown closed required private callbacks", callback.StatusCode)
	}
	// Closing public admission neither cancels nor completes an accepted request.
	select {
	case status := <-finished:
		t.Fatal("Accepted work ended before its dependency was released", status)
	default:
	}
	release <- struct{}{}
	select {
	case status := <-finished:
		if status != 204 {
			t.Fatal(status)
		}
	case <-time.After(time.Second):
		t.Fatal("Accepted request could not settle while admission was closed")
	}
}
