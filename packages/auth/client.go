package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// ServiceAuthToken only reads the supplied credential. It never creates a key.
func ServiceAuthToken(path string) string {
	data, err := storage.ReadFile(path)
	if err != nil {
		return ""
	}
	var record map[string]json.RawMessage
	var token string
	if json.Unmarshal(data, &record) != nil || json.Unmarshal(record["token"], &token) != nil {
		return ""
	}
	return j.Trim(token)
}

// Client lets the remaining native execution owner consult the one application
// auth owner. A disconnected request is never replayed or evaluated locally.
type Client struct {
	http *http.Client
}

func NewClient(socketPath string) *Client {
	return &Client{http: &http.Client{Transport: &http.Transport{
		DisableKeepAlives: true, DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		},
	}, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (c *Client) Request(ctx context.Context, q *j.Object) (*j.Object, error) {
	r, err := http.NewRequestWithContext(ctx, "POST", "http://core/_clara/auth", bytes.NewReader(j.Encode(q)))
	if err != nil {
		return nil, err
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Clara-Proxy-Owner", "1")
	response, err := c.http.Do(r)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}
	decoded, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	envelope := object(decoded)
	if response.StatusCode != 200 || envelope == nil || object(envelope.Get("value")) == nil {
		return nil, fmt.Errorf("Authentication owner unavailable (%d)", response.StatusCode)
	}
	return object(envelope.Get("value")), nil
}
