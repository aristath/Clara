package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func writeDesktopConfiguration(t *testing.T, path string, value map[string]any) {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func desktopFixture(t *testing.T) (string, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "desktop.json")
	return path, path
}

func authorizedHeader(token string) http.Header {
	header := http.Header{}
	header.Set("Authorization", "Bearer "+token)
	return header
}

func TestDesktopConfigurationKeepsCredentialsServerSideAndRequiresAllowedLoopbackTarget(t *testing.T) {
	path, _ := desktopFixture(t)
	config := map[string]any{"allowedUserIds": []string{"user-1"}, "username": "rdp-user", "password": "private-password", "hostname": "127.0.0.1", "port": 1024, "guacdPort": 4822}
	writeDesktopConfiguration(t, path, config)
	if value, err := loadDesktopConfiguration(path, "user-1"); err != nil || value == nil || value.Password != "private-password" {
		t.Fatal(value, err)
	}
	if value, err := loadDesktopConfiguration(path, "user-2"); err != nil || value != nil {
		t.Fatal(value, err)
	}
	for _, change := range []map[string]any{{"hostname": "external.example"}, {"port": 0}, {"guacdPort": 1.5}, {"password": ""}, {"allowedUserIds": "user-1"}} {
		merged := map[string]any{}
		for key, value := range config {
			merged[key] = value
		}
		for key, value := range change {
			merged[key] = value
		}
		writeDesktopConfiguration(t, path, merged)
		if value, err := loadDesktopConfiguration(path, "user-1"); err != nil || value != nil {
			t.Fatal(change, value, err)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if value, err := loadDesktopConfiguration(path, "user-1"); err != nil || value != nil {
		t.Fatal("Missing configuration did not deny access", value, err)
	}
	writeDesktopConfiguration(t, path, config)
	server := httptest.NewServer(desktopHandler(path, "controlled-token"))
	t.Cleanup(server.Close)
	unauthorized, err := http.NewRequest("GET", server.URL+"/available?user=user-1", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := server.Client().Do(unauthorized)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 403 {
		t.Fatal("Proxy token not required", response.StatusCode)
	}
	request, err := http.NewRequest("GET", server.URL+"/available?user=user-1", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header = authorizedHeader("controlled-token")
	response, err = server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		t.Fatal(response.StatusCode)
	}
	var availability map[string]bool
	if err := json.NewDecoder(response.Body).Decode(&availability); err != nil || availability["available"] != true {
		t.Fatal(availability, err)
	}
}

func TestDesktopNativeHandshakeOwnsCredentialsAndPreservesCombinedGraphicsAndClipboard(t *testing.T) {
	path, _ := desktopFixture(t)
	gateway, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { gateway.Close() })
	received := make(chan []string, 32)
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		conn, err := gateway.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		parser := desktopParser{}
		data := make([]byte, 4096)
		for {
			n, err := conn.Read(data)
			if n > 0 {
				parseError := parser.push(data[:n], func(parts []string) error {
					received <- append([]string{}, parts...)
					if parts[0] == "select" {
						wire := desktopInstruction("args", "VERSION_1_5_0", "hostname", "port", "username", "password", "security")
						for _, b := range []byte(wire) {
							if _, err := conn.Write([]byte{b}); err != nil {
								return err
							}
						}
					}
					if parts[0] == "connect" {
						_, err := io.WriteString(conn, desktopInstruction("ready", "original-id")+desktopInstruction("name", "Desktop 🍝")+desktopInstruction("clipboard", "3", "text/plain"))
						return err
					}
					return nil
				})
				if parseError != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	writeDesktopConfiguration(t, path, map[string]any{"allowedUserIds": []string{"user-1"}, "username": "server-user", "password": "server-secret", "hostname": "127.0.0.1", "port": 1024, "guacdPort": gateway.Addr().(*net.TCPAddr).Port})
	server := httptest.NewServer(desktopHandler(path, "controlled-token"))
	t.Cleanup(server.Close)
	header := http.Header{"Authorization": []string{"Bearer controlled-token"}}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/ws?user=user-1&width=640&height=480&hostname=evil&password=browser", header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	ws.SetReadDeadline(time.Now().Add(3 * time.Second))
	var wire string
	for i := 0; i < 3; i++ {
		_, data, err := ws.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		wire += string(data)
	}
	if !strings.Contains(wire, desktopInstruction("name", "Desktop 🍝")) || strings.Contains(wire, "server-secret") || strings.Contains(wire, "original-id") {
		t.Fatal(wire)
	}
	var handshake [][]string
	for len(handshake) < 6 {
		select {
		case parts := <-received:
			handshake = append(handshake, parts)
		case <-time.After(3 * time.Second):
			t.Fatal("Handshake incomplete", handshake)
		}
	}
	if !reflect.DeepEqual(handshake[0], []string{"select", "rdp"}) || !reflect.DeepEqual(handshake[1], []string{"size", "640", "480", "96"}) || !reflect.DeepEqual(handshake[5], []string{"connect", "VERSION_1_5_0", "127.0.0.1", "1024", "server-user", "server-secret", "nla"}) {
		t.Fatal(handshake)
	}
	if err := ws.WriteMessage(websocket.TextMessage, []byte(desktopInstruction("clipboard", "9", "text/plain")+desktopInstruction("blob", "9", "cGFzdGU=")+desktopInstruction("end", "9"))); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"clipboard", "blob", "end"} {
		select {
		case parts := <-received:
			if parts[0] != op {
				t.Fatal(parts)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Clipboard input lost")
		}
	}
	if err := ws.WriteMessage(websocket.TextMessage, []byte(desktopInstruction("select", "ssh"))); err != nil {
		t.Fatal(err)
	}
	_, _, err = ws.ReadMessage()
	if !websocket.IsCloseError(err, 1008) {
		t.Fatal("Client handshake override accepted", err)
	}
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("Disconnected desktop retained its TCP connection")
	}
}

// A gateway that stops consuming input must not keep the browser's session
// alive forever when its forwarding write can no longer make progress.
func TestDesktopStalledGatewayReleasesDisconnectedBrowser(t *testing.T) {
	path, _ := desktopFixture(t)
	gateway, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer gateway.Close()
	release := make(chan struct{})
	defer close(release)
	go func() {
		connection, err := gateway.Accept()
		if err != nil {
			return
		}
		defer connection.Close()
		_ = connection.(*net.TCPConn).SetReadBuffer(1024)
		parser := desktopParser{}
		data := make([]byte, 4096)
		ready := false
		for !ready {
			n, err := connection.Read(data)
			if err != nil {
				return
			}
			if parser.push(data[:n], func(parts []string) error {
				if parts[0] == "select" {
					_, err = io.WriteString(connection, desktopInstruction("args", "hostname"))
					return err
				}
				if parts[0] == "connect" {
					ready = true
					_, err = io.WriteString(connection, desktopInstruction("ready", "id"))
					return err
				}
				return nil
			}) != nil {
				return
			}
		}
		<-release
	}()
	writeDesktopConfiguration(t, path, map[string]any{"allowedUserIds": []string{"user-1"}, "username": "user", "password": "secret", "hostname": "127.0.0.1", "port": 1024, "guacdPort": gateway.Addr().(*net.TCPAddr).Port})
	returned := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(returned)
		desktopHandler(path, "controlled-token").ServeHTTP(w, r)
	}))
	defer server.Close()
	header := http.Header{"Authorization": []string{"Bearer controlled-token"}}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/ws?user=user-1", header)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	ws.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err := ws.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	sent := make(chan struct{})
	writing := make(chan struct{})
	go func() {
		defer close(writing)
		frame := []byte(desktopInstruction("blob", "1", strings.Repeat("x", 60000)))
		for i := 0; i < 4096; i++ {
			if err := ws.WriteMessage(websocket.TextMessage, frame); err != nil {
				return
			}
			if i == 15 {
				close(sent)
			}
		}
	}()
	select {
	case <-sent:
	case <-time.After(3 * time.Second):
		t.Fatal("Fixture did not fill gateway input")
	}
	// Allow the remaining input to fill the transport rather than racing the
	// first successful writes. Closing the browser must then release the owner.
	time.Sleep(100 * time.Millisecond)
	ws.Close()
	select {
	case <-returned:
	case <-time.After(18 * time.Second):
		t.Fatal("Stalled gateway retained its disconnected browser")
	}
	select {
	case <-writing:
	case <-time.After(time.Second):
		t.Fatal("Disconnected client writer survived")
	}
}
