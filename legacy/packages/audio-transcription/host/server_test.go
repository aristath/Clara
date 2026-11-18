package host

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"

	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestServerCloseCancelsPendingServiceAndWaitsForCleanup(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		_, _ = io.Copy(io.Discard, q.Body)
		close(started)
		<-q.Context().Done()
		close(stopped)
	}))
	defer backend.Close()
	s := NewServer(t.Context())
	job := s.Accept(j.Encode(j.New("id", 1, "request", j.New("op", "prepare-speech", "requestId", "pending", "config", j.New("speechURL", backend.URL), "input", j.New("input", "hello")))))
	result := make(chan []byte, 1)
	go func() { result <- job() }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("controlled service request did not start")
	}
	s.Close()
	if data := <-result; !strings.Contains(string(data), `"error"`) {
		t.Fatal("interrupted service request was reported successful", string(data))
	}
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("closing the native host left its service request running")
	}
}

func TestServerAdmitsCancellationBeforeDispatch(t *testing.T) {
	r, _, _ := fixtureRuntime(t)
	s := NewServer(context.Background())
	s.r = r
	defer s.Close()
	job := s.Accept([]byte(`{"id":1,"request":{"op":"inputs","requestId":"probe"}}`))
	s.Accept([]byte(`{"id":2,"request":{"op":"cancel","requestId":"probe"}}`))()
	var reply struct {
		ID    int `json:"id"`
		Reply struct {
			Value struct {
				Error  string `json:"error"`
				Status int    `json:"status"`
			} `json:"value"`
		} `json:"reply"`
	}
	if err := json.Unmarshal(job(), &reply); err != nil {
		t.Fatal(err)
	}
	if reply.ID != 1 || reply.Reply.Value.Error == "" || reply.Reply.Value.Status != 0 {
		t.Fatalf("cancel overtook registration: %#v", reply)
	}
	if got := s.Accept([]byte(`{"id":3,"request":{"op":"state"}}`))(); len(got) == 0 {
		t.Fatal("owner stopped serving after a canceled operation")
	}
}

func TestServerSerializesDevicesAndScopedLevels(t *testing.T) {
	r, _, _ := fixtureRuntime(t)
	r.SetInputUsers([]string{"alice"})
	s := NewServer(context.Background())
	s.r = r
	defer s.Close()
	for _, op := range []string{"inputs", "outputs", "levels", "state"} {
		request, _ := json.Marshal(map[string]any{"id": 1, "request": map[string]any{"op": op, "userId": "alice"}})
		var envelope struct {
			Reply struct {
				Value map[string]any `json:"value"`
			} `json:"reply"`
		}
		if err := json.Unmarshal(s.Accept(request)(), &envelope); err != nil {
			t.Fatal(err)
		}
		if err := envelope.Reply.Value["error"]; err != nil {
			t.Fatalf("%s failed: %v", op, err)
		}
		result := envelope.Reply.Value["result"]
		if op == "inputs" || op == "outputs" {
			rows := result.(map[string]any)[op].([]any)
			if len(rows) != 3 || rows[0].(map[string]any)["id"] != "jabra" || rows[2].(map[string]any)["available"] != false {
				t.Fatal("device serialization lost identity or availability", rows)
			}
		}
		if op == "levels" {
			level := result.(map[string]any)["input"].(map[string]any)["alice"].(map[string]any)
			if level["peak"] != float64(0) || level["available"] != false {
				t.Fatalf("scoped level differs: %#v", level)
			}
		}
	}
}
