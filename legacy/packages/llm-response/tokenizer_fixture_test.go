package response

import (
	"bytes"
	"encoding/json"
	chatcontext "github.com/aristath/go-chat-context"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"net/http"
)

// Existing transport/owner fixtures supply a deterministic tokenizer service.
// Tokenizer-specific tests below use their own explicit counts and failures.
func withTestTokenizer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/token-count" {
			next.ServeHTTP(w, r)
			return
		}
		data, _ := io.ReadAll(r.Body)
		v, _ := j.Decode(data)
		q, _ := v.(*j.Object)
		if q == nil {
			http.Error(w, "bad tokenizer fixture request", 400)
			return
		}
		// Never swallow a fixture's deliberate tokenizer behavior.
		if r.Header.Get("X-Test-Tokenizer-Explicit") != "" {
			r.Body = io.NopCloser(bytes.NewReader(data))
			next.ServeHTTP(w, r)
			return
		}
		tokens := chatcontext.Estimate(arrayFn(q.Get("messages")), arrayFn(q.Get("tools")), "safety")
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"tokens": tokens, "contextWindow": 200000, "model": q.Get("model")})
	})
}
func arrayFn(v any) []any { a, _ := v.([]any); return a }
