package domains

import (
	"context"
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

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

func TestDesktopProtocolPreservesFragmentedUnicodeAndRejectsInvalidInstructions(t *testing.T) {
	var received [][]string
	parser := desktopParser{}
	wire := desktopInstruction("clipboard", "🍝 café,;", "") + desktopInstruction("sync", "123")
	for _, b := range []byte(wire) {
		if err := parser.push([]byte{b}, func(parts []string) error { received = append(received, append([]string{}, parts...)); return nil }); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(received, [][]string{{"clipboard", "🍝 café,;", ""}, {"sync", "123"}}) {
		t.Fatal(received)
	}
	for _, wire := range []string{"x.key;", "1.a!", "99999999.a;", "1048577.a;"} {
		parser := desktopParser{}
		if err := parser.push([]byte(wire), func([]string) error { return nil }); err == nil {
			t.Fatal("Invalid instruction accepted", wire)
		}
	}
}

func TestDesktopProtocolNormalizesMalformedUTF8WithoutChangingInstructionLengths(t *testing.T) {
	for _, test := range []struct{ wire, value string }{{"4.name,2.\xff\xff;", "\ufffd\ufffd"}, {"4.name,2.\xe2\x82X;", "\ufffdX"}} {
		for _, fragmented := range []bool{false, true} {
			parser := desktopParser{}
			var received []string
			receive := func(parts []string) error { received = append([]string{}, parts...); return nil }
			if fragmented {
				for _, b := range []byte(test.wire) {
					if err := parser.push([]byte{b}, receive); err != nil {
						t.Fatal(err)
					}
				}
			} else if err := parser.push([]byte(test.wire), receive); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(received, []string{"name", test.value}) {
				t.Fatal(received, fragmented)
			}
		}
	}
}

func desktopFixture(t *testing.T) (*Handler, string) {
	t.Helper()
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, t.TempDir(), "user-1", nil)
	t.Cleanup(h.Close)
	return h, filepath.Join(root, "shared/desktop.json")
}

func TestDesktopConfigurationKeepsCredentialsServerSideAndRequiresAllowedLoopbackTarget(t *testing.T) {
	h, path := desktopFixture(t)
	config := j.New("allowedUserIds", []any{"user-1"}, "username", "rdp-user", "password", "private-password", "hostname", "127.0.0.1", "port", 1024, "guacdPort", 4822)
	write := func(value any) {
		t.Helper()
		if err := os.WriteFile(path, j.Encode(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(config)
	if value, err := h.desktopConfiguration(context.Background(), "user-1"); err != nil || value.Get("password") != "private-password" {
		t.Fatal(value, err)
	}
	if value, err := h.desktopConfiguration(context.Background(), "user-2"); err != nil || value != nil {
		t.Fatal(value, err)
	}
	for _, change := range []*j.Object{j.New("hostname", "external.example"), j.New("port", 0), j.New("guacdPort", 1.5), j.New("password", ""), j.New("allowedUserIds", "user-1")} {
		write(config.Copy().Merge(change))
		if value, err := h.desktopConfiguration(context.Background(), "user-1"); err != nil || value != nil {
			t.Fatal(change, value, err)
		}
	}
	write(config)
	w := httptest.NewRecorder()
	h.desktopHTTP(w, httptest.NewRequest("GET", "/api/desktop", nil), "user-1")
	if w.Code != 200 || w.Body.String() != `{"available":true}` {
		t.Fatal(w.Code, w.Body.String())
	}
	if err := os.Rename(filepath.Dir(path), filepath.Dir(path)+"-original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	write(config)
	if value, err := h.desktopConfiguration(context.Background(), "user-1"); err == nil || value != nil {
		t.Fatal("Substituted source accepted", value, err)
	}
	if err := os.RemoveAll(filepath.Dir(path)); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Dir(path)+"-original", filepath.Dir(path)); err != nil {
		t.Fatal(err)
	}
	if value, err := h.desktopConfiguration(context.Background(), "user-1"); err != nil || value == nil {
		t.Fatal("Original source did not recover", value, err)
	}
}

func TestDesktopNativeHandshakeOwnsCredentialsAndPreservesCombinedGraphicsAndClipboard(t *testing.T) {
	h, path := desktopFixture(t)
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
	config := j.New("allowedUserIds", []any{"user-1"}, "username", "server-user", "password", "server-secret", "hostname", "127.0.0.1", "port", 1024, "guacdPort", gateway.Addr().(*net.TCPAddr).Port)
	if err := os.WriteFile(path, j.Encode(config), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", false) }))
	t.Cleanup(server.Close)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/api/desktop/ws?width=640&height=480&hostname=evil&password=browser", nil)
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
	h, path := desktopFixture(t)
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
	config := j.New("allowedUserIds", []any{"user-1"}, "username", "user", "password", "secret", "hostname", "127.0.0.1", "port", 1024, "guacdPort", gateway.Addr().(*net.TCPAddr).Port)
	if err := os.WriteFile(path, j.Encode(config), 0600); err != nil {
		t.Fatal(err)
	}
	returned := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { defer close(returned); h.desktopHTTP(w, r, "user-1") }))
	defer server.Close()
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/api/desktop/ws", nil)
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
