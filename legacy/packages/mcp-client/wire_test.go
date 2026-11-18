package mcpclient

import (
	"io"
	"strings"
	"testing"
)

type byteReader struct{ io.Reader }

func (r byteReader) Read(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return r.Reader.Read(p)
}
func TestResultObservationPreservesBytesAndResponseIdentity(t *testing.T) {
	for _, test := range []struct{ name, kind, wire, want string }{
		{"JSON", "application/json", `{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"z":1,"a":2}}}`, `{"structuredContent":{"z":1,"a":2}}`},
		{"SSE fragments", "text/event-stream", "event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\r\ndata: \"result\":{\"structuredContent\":{\"z\":1,\"a\":2}}}\r\n\r\n", `{"structuredContent":{"z":1,"a":2}}`},
		{"Ignore other ID", "text/event-stream", "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"wrong\":true}}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"right\":true}}\n\n", `{"right":true}`},
		{"Ignore named event", "text/event-stream", "event: ignored\rdata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"wrong\":true}}\r\revent: message\rdata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"right\":true}}\r\r", `{"right":true}`},
		{"First response wins", "text/event-stream", "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"first\":true}}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"second\":true}}\n\n", `{"first":true}`},
		{"Protocol error wins", "text/event-stream", "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32602,\"message\":\"Invalid arguments\"}}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"wrong\":true}}\n\n", ""},
		{"Malformed stream", "text/event-stream", "broken line\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"wrong\":true}}\n\n", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			slot := &resultSlot{}
			slot.sent([]byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call"}`))
			body := observeBody(io.NopCloser(byteReader{strings.NewReader(test.wire)}), test.kind, slot, true)
			data, err := io.ReadAll(body)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != test.wire {
				t.Fatal("Observation changed bytes delivered to SDK")
			}
			if got := string(slot.result()); got != test.want {
				t.Fatalf("Wrong raw response retained: %q", got)
			}
		})
	}
}
