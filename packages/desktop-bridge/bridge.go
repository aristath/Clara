package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

// The shared remote display boundary. This service listens only on the
// loopback network, requires a bearer token from the Clara proxy and owns the
// RDP handshake; browser-supplied hostnames, passwords and handshake
// instructions can never select another server or override credentials.
type desktopConfiguration struct {
	AllowedUserIds []string `json:"allowedUserIds"`
	Username       string   `json:"username"`
	Password       string   `json:"password"`
	Hostname       string   `json:"hostname"`
	Port           float64  `json:"port"`
	GuacdPort      float64  `json:"guacdPort"`
}

// A missing, invalid or foreign configuration denies access without error.
func loadDesktopConfiguration(path, user string) (*desktopConfiguration, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var config desktopConfiguration
	if json.Unmarshal(data, &config) != nil {
		return nil, nil
	}
	if !slices.Contains(config.AllowedUserIds, user) || config.Username == "" || config.Password == "" || config.Hostname != "127.0.0.1" {
		return nil, nil
	}
	for _, port := range []float64{config.Port, config.GuacdPort} {
		if port < 1 || port > 65535 || port != float64(int(port)) {
			return nil, nil
		}
	}
	return &config, nil
}

func jsonResponse(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func uuid() string {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err) // A missing random source cannot mint session identities.
	}
	data[6] = data[6]&0x0f | 0x40
	data[8] = data[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", data[0:4], data[4:6], data[6:8], data[8:10], data[10:16])
}

func desktopHandler(configPath, token string) http.Handler {
	authorized := func(r *http.Request) bool {
		return token != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) == 1
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r) {
			jsonResponse(w, 403, map[string]string{"message": "Proxy token required"})
			return
		}
		if r.URL.Path == "/available" {
			if r.Method != "GET" {
				jsonResponse(w, 404, map[string]string{"message": "Not found"})
				return
			}
			config, err := loadDesktopConfiguration(configPath, r.URL.Query().Get("user"))
			if err != nil {
				jsonResponse(w, 503, map[string]string{"message": "Desktop configuration is temporarily unavailable"})
				return
			}
			jsonResponse(w, 200, map[string]bool{"available": config != nil})
			return
		}
		if r.URL.Path != "/ws" || !websocket.IsWebSocketUpgrade(r) {
			jsonResponse(w, 404, map[string]string{"message": "Not found"})
			return
		}
		desktopSession(w, r, configPath, r.URL.Query().Get("user"))
	})
}

func desktopSession(w http.ResponseWriter, r *http.Request, configPath, user string) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, Subprotocols: websocket.Subprotocols(r)}
	config, prepareError := loadDesktopConfiguration(configPath, user)
	if r.Context().Err() != nil {
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 * 1024)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stopWS := context.AfterFunc(ctx, func() { ws.Close() })
	defer stopWS()
	if prepareError != nil {
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1011, "Unable to open subscription"), time.Now().Add(time.Second))
		return
	}
	if config == nil {
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, ""), time.Now().Add(time.Second))
		return
	}
	var writing sync.Mutex
	send := func(text string) error {
		writing.Lock()
		defer writing.Unlock()
		// Bound a stalled peer without building another output queue.
		_ = ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
		return ws.WriteMessage(websocket.TextMessage, []byte(text))
	}
	fail := func(message string) {
		_ = send(desktopInstruction("error", message, "512"))
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1011, ""), time.Now().Add(time.Second))
		cancel()
	}
	deadline := time.Now().Add(15 * time.Second)
	connection, err := (&net.Dialer{Deadline: deadline}).DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(config.GuacdPort))))
	if err != nil {
		if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
			fail("Desktop connection timed out. Check that the desktop is unlocked.")
		} else {
			fail("Desktop gateway is unavailable. Try connecting again.")
		}
		return
	}
	defer connection.Close()
	stopTCP := context.AfterFunc(ctx, func() { connection.Close() })
	defer stopTCP()
	var tcpWriting sync.Mutex
	write := func(text string) error {
		tcpWriting.Lock()
		defer tcpWriting.Unlock()
		// A blocked gateway must not retain a disconnected browser forever.
		_ = connection.SetWriteDeadline(time.Now().Add(15 * time.Second))
		_, err := connection.Write([]byte(text))
		return err
	}
	var handshake atomic.Int32
	var closing atomic.Bool
	timer := time.AfterFunc(time.Until(deadline), func() {
		if handshake.CompareAndSwap(0, 2) {
			fail("Desktop connection timed out. Check that the desktop is unlocked.")
		}
	})
	defer timer.Stop()
	go func() {
		defer cancel()
		reject := func() {
			closing.Store(true)
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, ""), time.Now().Add(time.Second))
			_ = ws.SetReadDeadline(time.Now().Add(time.Second))
			for {
				if _, _, err := ws.ReadMessage(); err != nil {
					return
				}
			}
		}
		parser := desktopParser{}
		for {
			kind, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if kind != websocket.TextMessage || !utf8.Valid(data) {
				reject()
				return
			}
			err = parser.push(data, func(parts []string) error {
				op, args := parts[0], parts[1:]
				if op == "" && len(args) > 0 && args[0] == "ping" {
					return send(desktopInstruction(parts...))
				}
				if handshake.Load() != 1 || !slices.Contains([]string{"sync", "mouse", "key", "size", "clipboard", "blob", "end", "ack", "disconnect", "nop"}, op) {
					return errors.New("Invalid desktop input")
				}
				return write(desktopInstruction(parts...))
			})
			if err != nil {
				reject()
				return
			}
		}
	}()
	if err := write(desktopInstruction("select", "rdp")); err != nil {
		fail("Desktop gateway is unavailable. Try connecting again.")
		return
	}
	parser, argsReceived := desktopParser{}, false
	buffer := make([]byte, 32*1024)
	for {
		n, readError := connection.Read(buffer)
		err := parser.push(buffer[:n], func(parts []string) error {
			if closing.Load() {
				return nil
			}
			op, args := parts[0], parts[1:]
			if op == "args" && !argsReceived {
				argsReceived = true
				parameters := map[string]string{"hostname": "127.0.0.1", "port": strconv.Itoa(int(config.Port)), "username": config.Username, "password": config.Password, "security": "nla", "ignore-cert": "true", "enable-audio-input": "false", "disable-audio": "true", "enable-drive": "false", "resize-method": "display-update", "server-layout": "en-us-qwerty", "enable-wallpaper": "true", "enable-font-smoothing": "true", "disable-copy": "false", "disable-paste": "false"}
				if len(args) > 0 && len(args[0]) >= 8 && args[0][:8] == "VERSION_" {
					parameters[args[0]] = args[0]
				}
				size := func(name string, fallback int) string {
					value, err := strconv.ParseFloat(r.URL.Query().Get(name), 64)
					if err == nil && value >= 200 && value <= 7680 && value == float64(int(value)) {
						return strconv.Itoa(int(value))
					}
					return strconv.Itoa(fallback)
				}
				message := desktopInstruction("size", size("width", 1280), size("height", 800), "96") + desktopInstruction("audio") + desktopInstruction("video") + desktopInstruction("image", "image/png", "image/jpeg", "image/webp")
				values := []string{"connect"}
				for _, name := range args {
					values = append(values, parameters[name])
				}
				return write(message + desktopInstruction(values...))
			}
			if op == "ready" && argsReceived {
				if !handshake.CompareAndSwap(0, 1) && handshake.Load() != 1 {
					return context.Canceled
				}
				timer.Stop()
				return send(desktopInstruction("", uuid()))
			}
			if op == "error" {
				return errors.New("Could not connect to the desktop. Check that it is logged in and unlocked.")
			}
			if handshake.Load() != 1 {
				return errors.New("The desktop gateway returned an invalid response.")
			}
			return send(desktopInstruction(parts...))
		})
		if err != nil {
			if closing.Load() {
				<-ctx.Done()
				return
			}
			fail(err.Error())
			return
		}
		if readError != nil {
			if closing.Load() {
				<-ctx.Done()
				return
			}
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, ""), time.Now().Add(time.Second))
			return
		}
	}
}
