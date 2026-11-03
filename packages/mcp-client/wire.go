package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Keep the server's result bytes for presentation. Decoding through SDK structs
// otherwise reorders structured JSON and drops fields from resource blocks.
// The SDK still owns requests, response correlation, cancellation and sessions.
type resultSlot struct {
	mu          sync.Mutex
	data        json.RawMessage
	id          jsonrpc.ID
	seen        bool
	remoteError bool
}
type resultKey struct{}

func (s *resultSlot) capture(data []byte, allowResult bool) {
	message, err := jsonrpc.DecodeMessage(data)
	if response, ok := message.(*jsonrpc.Response); err == nil && ok {
		s.mu.Lock()
		if response.ID == s.id && !s.seen {
			s.seen = true
			s.remoteError = response.Error != nil
			if allowResult {
				s.data = bytes.Clone(response.Result)
			}
		}
		s.mu.Unlock()
	}
}
func (s *resultSlot) sent(data []byte) {
	message, err := jsonrpc.DecodeMessage(data)
	if request, ok := message.(*jsonrpc.Request); err == nil && ok && request.Method == "tools/call" {
		s.mu.Lock()
		s.id = request.ID
		s.mu.Unlock()
	}
}
func (s *resultSlot) result() json.RawMessage { s.mu.Lock(); defer s.mu.Unlock(); return s.data }
func (s *resultSlot) rejected() bool          { s.mu.Lock(); defer s.mu.Unlock(); return s.remoteError }

// Only stdio is wrapped; HTTP retains the SDK's private session-update hook.
type observedConnection struct {
	mcp.Connection
	mu      sync.Mutex
	pending map[jsonrpc.ID]*resultSlot
}

func (c *observedConnection) Write(ctx context.Context, message jsonrpc.Message) error {
	request, ok := message.(*jsonrpc.Request)
	if ok && request.Method == "tools/call" {
		if slot, ok := ctx.Value(resultKey{}).(*resultSlot); ok {
			c.mu.Lock()
			c.pending[request.ID] = slot
			c.mu.Unlock()
			context.AfterFunc(ctx, func() { c.mu.Lock(); delete(c.pending, request.ID); c.mu.Unlock() })
		}
	}
	return c.Connection.Write(ctx, message)
}
func (c *observedConnection) Read(ctx context.Context) (jsonrpc.Message, error) {
	message, err := c.Connection.Read(ctx)
	if response, ok := message.(*jsonrpc.Response); ok {
		c.mu.Lock()
		slot := c.pending[response.ID]
		delete(c.pending, response.ID)
		c.mu.Unlock()
		if slot != nil {
			slot.mu.Lock()
			slot.seen = true
			slot.remoteError = response.Error != nil
			slot.data = bytes.Clone(response.Result)
			slot.mu.Unlock()
		}
	}
	return message, err
}

// HTTP observation reads the same bytes as the SDK, without wrapping its
// Connection or starting another stream. Resumed SSE requests retain call ctx.
type observedBody struct {
	io.ReadCloser
	slot        *resultSlot
	sse         bool
	data        []byte
	line        []byte
	afterCR     bool
	eventName   string
	broken      bool
	allowResult bool
}

func (b *observedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if !b.sse {
		b.data = append(b.data, p[:n]...)
		if err == io.EOF {
			b.slot.capture(b.data, b.allowResult)
			b.data = nil
		}
		return n, err
	}
	for _, value := range p[:n] {
		if value == '\n' && b.afterCR {
			b.afterCR = false
			continue
		}
		b.afterCR = value == '\r'
		if value == '\r' || value == '\n' {
			b.endLine()
		} else {
			b.line = append(b.line, value)
		}
	}
	if err == io.EOF {
		b.endLine()
		b.dispatch()
	}
	return n, err
}
func (b *observedBody) endLine() {
	if len(b.line) == 0 {
		b.dispatch()
	} else {
		field, value, found := bytes.Cut(b.line, []byte(":"))
		if !found {
			b.broken = true
		}
		switch string(field) {
		case "data":
			b.data = append(b.data, bytes.TrimSpace(value)...)
			b.data = append(b.data, '\n')
		case "event":
			b.eventName = strings.TrimSpace(string(value))
		}
	}
	b.line = b.line[:0]
}
func (b *observedBody) dispatch() {
	if !b.broken && (b.eventName == "" || b.eventName == "message") {
		b.slot.capture(b.data, b.allowResult)
	}
	b.data = nil
	b.eventName = ""
}
func observeBody(body io.ReadCloser, contentType string, slot *resultSlot, allowResult bool) io.ReadCloser {
	return &observedBody{ReadCloser: body, slot: slot, allowResult: allowResult, sse: strings.HasPrefix(strings.ToLower(contentType), "text/event-stream")}
}
