package domains

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestArticleRequestRetainsSuccessFailuresAndMalformedResponsesWithoutNode(t *testing.T) {
	for _, test := range []struct {
		name   string
		status int
		body   string
		failed bool
	}{
		{"article", 200, `{"ok":true,"url":"https://example.test/a","content":"Literal α🐾"}`, false},
		{"extraction", 200, `{"ok":false,"status":"extraction_failed","error":"No readable paragraphs"}`, false},
		{"http", 503, "Original service outage α🐾", false},
		{"invalid", 200, "broken json", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var requests atomic.Int32
			body := j.New("url", "https://example.test/a", "refresh", true, "includeContent", true)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				data, err := io.ReadAll(r.Body)
				got, decodeErr := j.Decode(data)
				if err != nil || decodeErr != nil || !j.DeepEqual(got, body) || r.Method != "POST" || r.URL.Path != "/v1/articles/read" || r.Header.Get("Content-Type") != "application/json" {
					t.Error("Article request changed", r.URL, string(data))
				}
				w.WriteHeader(test.status)
				_, _ = io.WriteString(w, test.body)
			}))
			defer server.Close()
			provider := NewExecutionProvider(t.TempDir(), nil)
			defer func() {
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				if err := provider.Close(ctx); err != nil {
					t.Error(err)
				}
			}()
			input := physicalTestInput("url-summarizer")
			objectValue(input.Get("effect")).Merge(j.New("baseURL", server.URL+"/", "body", body))
			start := j.New("command", "start", "id", "article", "input", input)
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
				t.Fatal(err)
			}
			reply := waitNativePhysicalReceipt(t, provider, "article")
			if reply.Has("failure") != test.failed {
				t.Fatal(reply)
			}
			if !test.failed {
				value := objectValue(reply.Get("value"))
				var expected any = test.body
				if test.status == 200 {
					expected, _ = j.Decode([]byte(test.body))
				}
				if contextNumber(value.Get("status")) != float64(test.status) || !j.DeepEqual(value.Get("body"), expected) {
					t.Fatal(reply)
				}
			}
			if repeated, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil || !j.DeepEqual(reply, repeated) || requests.Load() != 1 {
				t.Fatal("Article response was lost or requested again", repeated, err, requests.Load())
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "article", "receipt", reply.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestArticleRetainsItsAcceptedResponseAfterCancellation(t *testing.T) {
	accepted, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(release) }) }
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		close(accepted)
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("Cancellation discarded accepted response")
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"summary":"Accepted literal response"}`)
	}))
	defer server.Close()
	defer finish()
	provider := NewExecutionProvider(t.TempDir(), nil)
	defer func() {
		finish()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
		}
	}()
	input := physicalTestInput("url-summarizer")
	objectValue(input.Get("effect")).Merge(j.New("baseURL", server.URL, "body", j.New("url", "https://example.test")))
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "article", "input", input)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-accepted:
	case <-time.After(time.Second):
		t.Fatal("Article request did not start")
	}
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "cancel", "id", "article")); err != nil {
		t.Fatal(err)
	}
	finish()
	reply := waitNativePhysicalReceipt(t, provider, "article")
	if reply.Has("failure") || objectValue(objectValue(reply.Get("value")).Get("body")).Get("summary") != "Accepted literal response" {
		t.Fatal("Cancellation lost original response", reply)
	}
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "article", "receipt", reply.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}

func TestArticleRejectsURLCredentialsBeforeSendingARequest(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requests.Add(1) }))
	defer server.Close()
	base := "http://user:secret@" + strings.TrimPrefix(server.URL, "http://")
	reply := physicalArticle(t.Context(), j.New("baseURL", base, "body", j.New("url", "https://example.test")))
	if !reply.Has("failure") || requests.Load() != 0 {
		t.Fatal("Invalid service credentials reached the network", reply)
	}
}
