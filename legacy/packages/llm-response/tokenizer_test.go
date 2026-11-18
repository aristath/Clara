package response

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestTokenizerBudgetsMeasuredPromptInsteadOfByteHeuristic(t *testing.T) {
	var captured *Object
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/token-count" {
			t.Error(r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer fixture-key" {
			t.Error("tokenizer omitted model credentials")
		}
		data, _ := io.ReadAll(r.Body)
		v, _ := j.Decode(data)
		captured = obj(v)
		json.NewEncoder(w).Encode(map[string]any{"tokens": 1000, "contextWindow": 10000, "model": "physical"})
	}))
	defer server.Close()
	request := New("model", "alias", "messages", []any{New("role", "user", "content", strings.Repeat("opaque", 10000))}, "max_tokens", 9000, "chat_template", "selected template", "chat_template_kwargs", New("enable_thinking", false))
	measured, err := BudgetRequest(context.Background(), New("baseURL", server.URL+"/v1", "apiKey", "fixture-key"), request, 10000)
	if err != nil || measured.Get("max_tokens") != float64(6952) {
		t.Fatal(measured, err)
	}
	if captured.Get("load_model") != true || captured.Get("chat_template") != "selected template" || obj(captured.Get("chat_template_kwargs")).Get("enable_thinking") != false {
		t.Fatal("inexact request sent for tokenization")
	}
	if num(request.Get("max_tokens")) != 9000 {
		t.Fatal("input request mutated")
	}
}

func TestTokenizerRetriesTransientOutageAndNeverGuesses(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 2 {
			w.WriteHeader(503)
			io.WriteString(w, `{"error":"recovering","code":"model_busy"}`)
			return
		}
		io.WriteString(w, `{"tokens":77,"contextWindow":200000}`)
	}))
	defer server.Close()
	count, err := CountTokens(context.Background(), New("baseURL", server.URL+"/v1"), New("model", "alias", "messages", []any{New("role", "user", "content", "hi")}))
	if err != nil || count.Get("tokens") != float64(77) || calls.Load() != 2 {
		t.Fatal(count, err, calls.Load())
	}
}

func TestTokenizerInvalidCountAndCancellationDoNotPermitGeneration(t *testing.T) {
	for _, reply := range []string{`{"contextWindow":200000}`, `{"tokens":-1,"contextWindow":200000}`} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, reply) }))
		_, err := CountTokens(context.Background(), New("baseURL", server.URL+"/v1"), New("model", "alias"))
		server.Close()
		if err == nil {
			t.Fatal("invalid tokenizer count accepted", reply)
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(503)
		io.WriteString(w, `{"error":"recovering"}`)
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := CountTokens(ctx, New("baseURL", server.URL+"/v1"), New("model", "alias"))
	if err == nil || ctx.Err() == nil {
		t.Fatal("tokenizer retry ignored cancellation", err)
	}
}

func TestFinalWireBudgetCountsAppliedTemplateBeforeSending(t *testing.T) {
	var wire, tokenized *Object
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		v, _ := j.Decode(data)
		q := obj(v)
		if r.URL.Path == "/api/token-count" {
			tokenized = q
			io.WriteString(w, `{"tokens":1000,"contextWindow":10000}`)
			return
		}
		wire = q
		io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer server.Close()
	err := Execute(context.Background(), New("client", New("baseURL", server.URL+"/v1"), "params", New("model", "alias", "messages", []any{New("role", "user", "content", "hi")}, "max_tokens", 9000, "chat_template", "selected")), func(*Object) error { return nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	if num(wire.Get("max_tokens")) != 6952 || tokenized.Get("chat_template") != wire.Get("chat_template") || !j.DeepEqual(tokenized.Get("messages"), wire.Get("messages")) {
		t.Fatal("wire budgeting did not use the tokenizer")
	}
}
