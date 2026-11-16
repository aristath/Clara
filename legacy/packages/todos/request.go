// Package todos connects Clara's agenda and automation consumers to the task app.
// The standalone application is the only task-store writer.
package todos

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type Object = map[string]any

// ConfigPath selects Clara's private JSON service connection, not task storage.
type Client struct {
	ConfigPath string
	HTTP       *http.Client
}
type Config struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func NewClient() *Client {
	return &Client{HTTP: &http.Client{Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext, ResponseHeaderTimeout: time.Minute}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}
func (c *Client) Run(q Object) (any, error) {
	path := c.ConfigPath
	if path == "" {
		directory, _ := q["directory"].(string)
		if directory == "" {
			return nil, errors.New("Task app connection is not configured")
		}
		path = filepath.Join(filepath.Dir(filepath.Dir(directory)), "todo-app.json")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("Task app connection unavailable (%s): %w", path, err)
	}
	var config Config
	if err = json.Unmarshal(data, &config); err != nil {
		return nil, fmt.Errorf("Task app connection configuration: %w", err)
	}
	if config.URL == "" || config.Token == "" {
		return nil, errors.New("Task app connection requires url and token")
	}
	data, err = json.Marshal(q)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequest("POST", strings.TrimRight(config.URL, "/")+"/api/engine", bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+config.Token)
	// No automatic retry: a lost response can follow a durably accepted write.
	response, err := c.HTTP.Do(request)
	if err != nil {
		return nil, fmt.Errorf("Task app request could not be confirmed; inspect the task before retrying: %w", err)
	}
	defer response.Body.Close()
	data, err = io.ReadAll(io.LimitReader(response.Body, 128<<20))
	if err != nil {
		return nil, fmt.Errorf("Task app response could not be confirmed: %w", err)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		var failure struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &failure)
		if failure.Error == "" {
			failure.Error = fmt.Sprintf("Task app returned HTTP %d", response.StatusCode)
		}
		return nil, errors.New(failure.Error)
	}
	var value any
	if err = json.Unmarshal(data, &value); err != nil {
		return nil, fmt.Errorf("Task app response could not be read; inspect the existing result before retrying: %w", err)
	}
	return value, nil
}
func (c *Client) Dispatch(input []byte) <-chan []byte {
	out := make(chan []byte, 1)
	go func() {
		var q Object
		err := json.Unmarshal(input, &q)
		if err != nil {
			out <- Reply(nil, err)
			return
		}
		value, err := c.Run(q)
		out <- Reply(value, err)
	}()
	return out
}
func Reply(value any, err error) []byte {
	reply := Object{"value": value}
	if err != nil {
		reply = Object{"error": err.Error()}
	}
	data, e := json.Marshal(reply)
	if e != nil {
		return []byte(`{"error":"Task app response encoding failed"}`)
	}
	return data
}
