package domains

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

func (h *Handler) desktopConfiguration(ctx context.Context, user string) (*j.Object, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	source, err := h.sharedSource(nil)
	if err != nil {
		if source != nil && source.Shared == nil && os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	root, err := source.Shared.OpenRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	data, err := storage.ReadRegularFileInRoot(root, "desktop.json")
	if err != nil {
		return nil, nil
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, nil
	}
	config := objectValue(value)
	if !slices.Contains(values(config.Get("allowedUserIds")), any(user)) || stringValue(config.Get("username")) == "" || stringValue(config.Get("password")) == "" || config.Get("hostname") != "127.0.0.1" {
		return nil, nil
	}
	for _, field := range []string{"port", "guacdPort"} {
		port, ok := config.Get(field).(float64)
		if !ok || port < 1 || port > 65535 || port != float64(int(port)) {
			return nil, nil
		}
	}
	if err := h.rememberObservations(ctx); err != nil {
		return nil, err
	}
	return config, nil
}

func (h *Handler) desktopHTTP(w http.ResponseWriter, r *http.Request, user string) {
	if user == "" {
		jsonResponse(w, 401, j.New("message", "Login required"))
		return
	}
	if r.URL.Path == "/api/desktop" {
		if r.Method != "HEAD" && r.Method+" "+r.URL.Path != "GET /api/desktop" {
			jsonResponse(w, 404, j.New("message", "Not found"))
			return
		}
		config, err := h.desktopConfiguration(r.Context(), user)
		if err != nil {
			jsonResponse(w, 503, j.New("message", "Desktop configuration is temporarily unavailable"))
			return
		}
		jsonResponse(w, 200, j.New("available", config != nil))
		return
	}
	if !websocket.IsWebSocketUpgrade(r) {
		jsonResponse(w, 404, j.New("message", "Not found"))
		return
	}
	config, prepareError := h.desktopConfiguration(r.Context(), user)
	if r.Context().Err() != nil {
		return
	}
	upgrade := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, Subprotocols: websocket.Subprotocols(r)}
	ws, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(64 * 1024)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(ctx, func() { ws.Close() })
	defer stop()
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
	connection, err := (&net.Dialer{Deadline: deadline}).DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(contextNumber(config.Get("guacdPort"))))))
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
				parameters := map[string]string{"hostname": "127.0.0.1", "port": strconv.Itoa(int(contextNumber(config.Get("port")))), "username": stringValue(config.Get("username")), "password": stringValue(config.Get("password")), "security": "nla", "ignore-cert": "true", "enable-audio-input": "false", "disable-audio": "true", "enable-drive": "false", "resize-method": "display-update", "server-layout": "en-us-qwerty", "enable-wallpaper": "true", "enable-font-smoothing": "true", "disable-copy": "false", "disable-paste": "false"}
				if len(args) > 0 && len(args[0]) >= 8 && args[0][:8] == "VERSION_" {
					parameters[args[0]] = args[0]
				}
				size := func(name string, fallback int) string {
					value := contextNumber(j.Number(r.URL.Query().Get(name)))
					if value >= 200 && value <= 7680 && value == float64(int(value)) {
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
