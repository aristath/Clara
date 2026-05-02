package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type APIClient struct {
	BaseURL    string
	UserID     string
	HTTPClient *http.Client
}

type Session struct {
	ID            string  `json:"id"`
	Name          string  `json:"name"`
	CreatedAt     int64   `json:"created_at"`
	UpdatedAt     int64   `json:"updated_at"`
	AgentID       *string `json:"agent_id"`
	LatestMessage string  `json:"latest_message"`
}

type MessageContent struct {
	Version int           `json:"version"`
	Parts   []MessagePart `json:"parts"`
}

type MessagePart struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	AssetID  string `json:"assetId,omitempty"`
	Filename string `json:"filename,omitempty"`
	Alt      string `json:"alt,omitempty"`
}

type ChatMessage struct {
	ID        int            `json:"id,omitempty"`
	Role      string         `json:"role"`
	Content   MessageContent `json:"content"`
	CreatedAt int64          `json:"created_at,omitempty"`
}

type streamEvent struct {
	Text string
	Err  error
	Done bool
}

func NewAPIClient(baseURL, userID string) *APIClient {
	baseURL = strings.TrimRight(baseURL, "/")
	if baseURL == "" {
		baseURL = "http://127.0.0.1:3000"
	}
	return &APIClient{
		BaseURL: baseURL,
		UserID:  userID,
		HTTPClient: &http.Client{
			Timeout: 0,
		},
	}
}

func TextContent(text string) MessageContent {
	parts := []MessagePart{}
	if text != "" {
		parts = append(parts, MessagePart{Type: "text", Text: text})
	}
	return MessageContent{Version: 1, Parts: parts}
}

func DisplayText(content MessageContent) string {
	var parts []string
	for _, part := range content.Parts {
		switch part.Type {
		case "text":
			parts = append(parts, part.Text)
		case "image":
			label := part.Alt
			if label == "" {
				label = part.Filename
			}
			if label == "" {
				label = "image"
			}
			parts = append(parts, "[Image: "+label+"]")
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func (c *APIClient) ListSessions(ctx context.Context) ([]Session, error) {
	var sessions []Session
	err := c.doJSON(ctx, http.MethodGet, "/api/sessions", nil, &sessions)
	return sessions, err
}

func (c *APIClient) CreateSession(ctx context.Context, name string) (Session, error) {
	body := map[string]string{"name": name}
	var session Session
	err := c.doJSON(ctx, http.MethodPost, "/api/sessions", body, &session)
	return session, err
}

func (c *APIClient) LoadMessages(ctx context.Context, sessionID string) ([]ChatMessage, error) {
	var messages []ChatMessage
	err := c.doJSON(ctx, http.MethodGet, "/api/sessions/"+url.PathEscape(sessionID)+"/messages", nil, &messages)
	return messages, err
}

func (c *APIClient) AppendMessage(ctx context.Context, sessionID, role string, content MessageContent) error {
	body := map[string]any{"role": role, "content": content}
	var result map[string]any
	return c.doJSON(ctx, http.MethodPost, "/api/sessions/"+url.PathEscape(sessionID)+"/messages", body, &result)
}

func (c *APIClient) CancelChat(ctx context.Context, sessionID string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := c.newRequest(ctx, http.MethodDelete, "/api/chat?sessionId="+url.QueryEscape(sessionID), nil)
	if err != nil {
		return err
	}
	res, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent && res.StatusCode != http.StatusNotFound {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
		return fmt.Errorf("cancel failed: %s %s", res.Status, strings.TrimSpace(string(body)))
	}
	return nil
}

func (c *APIClient) StreamChat(ctx context.Context, sessionID string, messages []ChatMessage, mode string, out chan<- streamEvent) {
	defer close(out)
	body := map[string]any{
		"sessionId": sessionID,
		"messages":  messages,
		"mode":      mode,
	}
	payload, err := json.Marshal(body)
	if err != nil {
		out <- streamEvent{Err: err}
		return
	}
	req, err := c.newRequest(ctx, http.MethodPost, "/api/chat", bytes.NewReader(payload))
	if err != nil {
		out <- streamEvent{Err: err}
		return
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.HTTPClient.Do(req)
	if err != nil {
		out <- streamEvent{Err: err}
		return
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		out <- streamEvent{Err: fmt.Errorf("chat failed: %s %s", res.Status, strings.TrimSpace(string(body)))}
		return
	}
	reader := bufio.NewReader(res.Body)
	buf := make([]byte, 2048)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			out <- streamEvent{Text: string(buf[:n])}
		}
		if err != nil {
			if err != io.EOF {
				out <- streamEvent{Err: err}
			}
			out <- streamEvent{Done: true}
			return
		}
	}
}

func (c *APIClient) doJSON(ctx context.Context, method, path string, body any, target any) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var reader io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(payload)
	}
	req, err := c.newRequest(ctx, method, path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return fmt.Errorf("%s %s failed: %s %s", method, path, res.Status, strings.TrimSpace(string(body)))
	}
	if target == nil {
		return nil
	}
	return json.NewDecoder(res.Body).Decode(target)
}

func (c *APIClient) newRequest(ctx context.Context, method, path string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, body)
	if err != nil {
		return nil, err
	}
	if c.UserID != "" {
		req.Header.Set("X-Assistant-User", c.UserID)
	}
	return req, nil
}
