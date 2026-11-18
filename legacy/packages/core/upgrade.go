package core

import (
	"bufio"
	"net"
	"net/http"
)

// ReverseProxy copies the hijacked connection directly. Preserve bytes the
// HTTP server already buffered after the upgrade headers (a pipelined frame).
type upgradeResponse struct{ http.ResponseWriter }

func (w upgradeResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w upgradeResponse) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	connection, stream, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil && stream.Reader.Buffered() > 0 {
		connection = &bufferedUpgrade{Conn: connection, reader: stream.Reader}
	}
	return connection, stream, err
}

type bufferedUpgrade struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedUpgrade) Read(data []byte) (int, error) { return c.reader.Read(data) }
