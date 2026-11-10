package response

import (
	"bufio"
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func inputRequest(base string, protected bool) *Object {
	return New("client", New("baseURL", base+"/v1", "apiKey", "fixture-key", "priority", "background"), "params", New("model", "fixture-model", "messages", []any{New("role", "system", "content", "instructions"), New("role", "user", "content", "question"), New("role", "system", "content", "runtime")}, "stream", true, "seed", 7), "protected", protected, "options", New())
}
func TestTransportMatchesRealTypeScriptCapture(t *testing.T) {
	data, err := os.ReadFile("testdata/transport-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, _ := j.Decode(data)
	fixture := obj(value)
	// Exact final budgeting now makes the existing default output cap explicit.
	for _, v := range arr(fixture.Get("wire")) {
		obj(obj(v).Get("body")).Set("max_tokens", float64(32768))
	}
	for _, v := range arr(fixture.Get("callbacks")) {
		obj(v).Set("max_tokens", float64(32768))
	}
	var wires, callbacks, chunks []any
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		body, _ := j.Decode(data)
		wires = append(wires, New("path", r.URL.Path, "priority", r.Header.Get("x-inference-priority"), "authorization", r.Header.Get("authorization"), "body", body))
		switch len(wires) {
		case 1:
			w.Header().Set("retry-after-ms", "0")
			w.WriteHeader(429)
			_, _ = io.WriteString(w, `{"error":{"message":"busy"}}`)
		case 2:
			w.WriteHeader(400)
			_, _ = io.WriteString(w, `{"error":{"message":"System messages not supported"}}`)
		default:
			w.Header().Set("content-type", "text/event-stream")
			for _, chunk := range arr(fixture.Get("chunks")) {
				_, _ = io.WriteString(w, "data: "+js(chunk)+"\r\n\r\n")
			}
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		}
	})))
	defer server.Close()
	input := inputRequest(server.URL, true)
	obj(input.Get("options")).Set("onRequest", true)
	err = Execute(context.Background(), input, func(event *Object) error {
		if event.Get("type") == "chunk" {
			chunks = append(chunks, event.Get("chunk"))
		}
		return nil
	}, func(event *Object) (*Object, error) {
		callbacks = append(callbacks, j.Clone(event.Get("request")))
		return New("request", event.Get("request")), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, actual := range map[string]any{"wire": wires, "callbacks": callbacks, "chunks": chunks} {
		if !j.DeepEqual(actual, fixture.Get(name)) {
			t.Errorf("%s\ngot %s\nwant %s", name, js(actual), js(fixture.Get(name)))
		}
	}
	if got := retryDelay(http.Header{"Retry-After-Ms": []string{"12"}}, 0, true); got != 12*time.Millisecond {
		t.Fatal(got)
	}
}
func TestStreamFramingAndTruncation(t *testing.T) {
	raw := `{"choices":[{"delta":{"content":"Καλημέρα"},"finish_reason":"stop"}]}`
	for _, delimiter := range []string{"\n", "\r", "\r\n"} {
		var chunks []any
		err := ReadSSE(context.Background(), strings.NewReader(": ping"+delimiter+"data: "+raw+delimiter+delimiter+"data: [DONE]"+delimiter+delimiter), func(chunk *Object) error { chunks = append(chunks, chunk); return nil })
		if err != nil || len(chunks) != 1 {
			t.Fatalf("%q: %v %s", delimiter, err, js(chunks))
		}
	}
	for _, input := range []string{"", `data: {"choices":[]}`, "data: {\"choices\":[]}\n\n"} {
		if err := ReadSSE(context.Background(), strings.NewReader(input), func(*Object) error { return nil }); err == nil {
			t.Fatalf("Truncated stream accepted: %q", input)
		}
	}
	large := strings.Repeat("x", 128*1024)
	if err := ReadSSE(context.Background(), strings.NewReader("data: "+js(New("choices", []any{New("delta", New("content", large), "finish_reason", "stop")}))+"\n\n"), func(chunk *Object) error {
		if text(obj(obj(arr(chunk.Get("choices"))[0]).Get("delta")).Get("content")) != large {
			t.Fatal("large event damaged")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
func TestRepetitionHealingPreservesSeedAndCallbacks(t *testing.T) {
	var attempts atomic.Int32
	var seeds []any
	var lock sync.Mutex
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		v, _ := j.Decode(data)
		lock.Lock()
		seeds = append(seeds, obj(v).Get("seed"))
		lock.Unlock()
		n := attempts.Add(1)
		w.Header().Set("content-type", "text/event-stream")
		content := "safe"
		if n == 1 {
			content = "abcabcabc"
		}
		_, _ = io.WriteString(w, "data: "+js(New("choices", []any{New("index", 0, "delta", New("content", content), "finish_reason", "stop")}))+"\n\ndata: [DONE]\n\n")
	})))
	defer server.Close()
	input := inputRequest(server.URL, true)
	options := obj(input.Get("options"))
	options.Set("loopGuard", New("repeats", 3, "checkIntervalMs", 0))
	options.Set("onLoopDetected", true)
	loops := 0
	published := ""
	err := Execute(context.Background(), input, func(e *Object) error {
		if e.Get("type") == "chunk" {
			published += text(obj(obj(arr(obj(e.Get("chunk")).Get("choices"))[0]).Get("delta")).Get("content"))
		}
		return nil
	}, func(e *Object) (*Object, error) {
		loops++
		if e.Get("attempt") != float64(0) || e.Get("willRetry") != true {
			t.Error(js(e))
		}
		return New(), nil
	})
	if err != nil || loops != 1 || published != "safe" || js(seeds) != "[7,8]" {
		t.Fatalf("%v %d %q %s", err, loops, published, js(seeds))
	}
}
func TestCancellationClosesProviderAndDoesNotReplay(t *testing.T) {
	for _, phase := range []string{"headers", "stream", "backoff"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			started := make(chan struct{})
			closed := make(chan struct{})
			var calls atomic.Int32
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				io.Copy(io.Discard, r.Body)
				if phase == "backoff" {
					w.Header().Set("retry-after", "600")
					w.WriteHeader(429)
					_, _ = io.WriteString(w, `{"error":{"message":"wait"}}`)
					close(started)
					close(closed)
					return
				}
				if phase == "stream" {
					w.Header().Set("content-type", "text/event-stream")
					_, _ = io.WriteString(w, "data: {\"choices\":[]}\n\n")
					w.(http.Flusher).Flush()
				}
				close(started)
				<-r.Context().Done()
				close(closed)
			})))
			defer server.Close()
			finished := make(chan error, 1)
			go func() {
				finished <- Execute(ctx, inputRequest(server.URL, true), func(*Object) error { return nil }, nil)
			}()
			<-started
			cancel()
			select {
			case err := <-finished:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("%v", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("Cancellation stuck")
			}
			select {
			case <-closed:
			case <-time.After(time.Second):
				t.Fatal("Provider left running")
			}
			if calls.Load() != 1 {
				t.Fatal("Request replayed")
			}
		})
	}
}
func TestModelDiscoveryCacheAndAliases(t *testing.T) {
	var unavailable atomic.Bool
	var authoritativeEmpty atomic.Bool
	var missingCapacity atomic.Bool
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if unavailable.Load() {
			w.WriteHeader(503)
			return
		}
		switch r.URL.Path {
		case "/api/models":
			if missingCapacity.Load() {
				io.WriteString(w, `[{"id":"physical","profile":"vision"}]`)
			} else if authoritativeEmpty.Load() {
				_, _ = io.WriteString(w, "[]")
			} else {
				_, _ = io.WriteString(w, `[{"id":"physical","profile":"vision","context":"131072"}]`)
			}
		case "/api/aliases":
			_, _ = io.WriteString(w, `[{"alias":"main","target":"physical"},{"alias":"default","target":"main"},{"alias":"cycle","target":"cycle"}]`)
		default:
			w.WriteHeader(404)
		}
	})))
	defer server.Close()
	client := Client(New("baseURL", server.URL+"/v1"))
	defer client.HTTP.CloseIdleConnections()
	discovered := client.RouterModels(context.Background())
	if obj(discovered.Get("contexts")).Get("default") != float64(131072) || obj(obj(discovered.Get("capabilities")).Get("main")).Get("multimodal") != true || obj(discovered.Get("contexts")).Has("cycle") {
		t.Fatal(js(discovered))
	}
	if got := client.ContextWindow(context.Background(), "default"); got != float64(131072) {
		t.Fatal(got)
	}
	unavailable.Store(true)
	if got := client.ContextWindow(context.Background(), "default"); got != float64(131072) {
		t.Fatal("Lost cache on outage", got)
	}
	unavailable.Store(false)
	missingCapacity.Store(true)
	if got := client.ContextWindow(context.Background(), "default"); got != float64(131072) {
		t.Fatal("Missing capacity erased cached fact", got)
	}
	missingCapacity.Store(false)
	authoritativeEmpty.Store(true)
	if got := client.ContextWindow(context.Background(), "default"); got != nil {
		t.Fatal("Authoritative deletion ignored", got)
	}
}

func TestDiscardedPipeCancelsWithoutReplay(t *testing.T) {
	var calls atomic.Int32
	stopped := make(chan struct{})
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"incremental\"}}]}\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(stopped)
	})))
	defer server.Close()
	input, send := io.Pipe()
	receive, output := io.Pipe()
	finished := make(chan error, 1)
	go func() { finished <- ServeRequest(context.Background(), input, output); output.Close() }()
	events := make(chan string, 4)
	go func() {
		reader := bufio.NewReader(receive)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 {
				value, _ := j.Decode(line)
				events <- text(obj(value).Get("type"))
			}
			if err != nil {
				close(events)
				return
			}
		}
	}()
	if _, err := send.Write(append(j.Encode(inputRequest(server.URL, true)), '\n')); err != nil {
		t.Fatal(err)
	}
	select {
	case event := <-events:
		if event != "chunk" {
			t.Fatal(event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("No incremental output")
	}
	send.Close()
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("Lost owner left inference running")
	}
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Pipe did not finish")
	}
	if calls.Load() != 1 {
		t.Fatal("Pipe loss replayed inference")
	}
	for range events {
	}
}
func TestRetryDelaysAndDefaultTimeouts(t *testing.T) {
	for _, c := range []struct {
		header   http.Header
		expected time.Duration
	}{
		{http.Header{"Retry-After-Ms": []string{"1.5 trailing"}}, 1500 * time.Microsecond},
		{http.Header{"Retry-After": []string{"0.25"}}, 250 * time.Millisecond},
		{http.Header{"X-Ratelimit-Limit-Tokens-Minute": []string{"25000"}}, 65 * time.Second},
		{http.Header{"X-Ratelimit-Remaining-Tokens-Minute": []string{"0"}}, 65 * time.Second},
	} {
		if got := retryDelay(c.header, 0, true); got != c.expected {
			t.Fatalf("%v: %v != %v", c.header, got, c.expected)
		}
	}
	client := Client(New())
	if client.HTTP.Transport.(*http.Transport).ResponseHeaderTimeout != 30*time.Minute {
		t.Fatal("Regular idle deadline changed")
	}
	client.HTTP.CloseIdleConnections()
	bare := Client(New("idleTimeoutMs", 0))
	if bare.HTTP.Transport.(*http.Transport).ResponseHeaderTimeout != 0 {
		t.Fatal("Subconscious prefill now bounded")
	}
	bare.HTTP.CloseIdleConnections()
}
func TestExpiredCacheAndMalformedDiscovery(t *testing.T) {
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"unexpected":"unavailable"}`) })))
	defer server.Close()
	client := Client(New("baseURL", server.URL+"/v1"))
	defer client.HTTP.CloseIdleConnections()
	key := client.BaseURL + "\nmodel"
	contextCache.Lock()
	contextCache.entries[key] = cachedContext{8192, time.Now().Add(time.Minute)}
	contextCache.Unlock()
	if result := client.ContextWindow(context.Background(), "model"); result != float64(8192) {
		t.Fatal("Malformed inventory erased known context", result)
	}
	contextCache.Lock()
	contextCache.entries[key] = cachedContext{8192, time.Now().Add(-time.Millisecond)}
	contextCache.Unlock()
	if result := client.ContextWindow(context.Background(), "model"); result != nil {
		t.Fatal("Expired context accepted", result)
	}
}

func TestNativeGuardRollingTail(t *testing.T) {
	guard := newRequestGuard(New("loopGuard", New("windowBytes", 12, "repeats", 3, "checkIntervalMs", 0)))
	feed := func(text string) { guard.feed(New("choices", []any{New("index", 0, "delta", New("content", text))})) }
	for i := 0; i < 100; i++ {
		feed("abcdef")
	}
	if len(guard.choices[0].buffer) != 12 || guard.scan(false) != nil {
		t.Fatal("Tail was not bounded")
	}
	feed("abcdabcdabcd")
	if hit := guard.scan(false); hit == nil || hit.Get("period") != float64(4) {
		t.Fatal("Trimmed suffix not detected", js(hit))
	}
	cfg := GuardConfig(New("windowBytes", "not a number", "repeats", "3"))
	if cfg.Get("windowBytes") != float64(256*1024) || cfg.Get("repeats") != float64(3) {
		t.Fatal("Equivalent input not recovered", js(cfg))
	}
}

func TestAllChoicesMustFinishWithoutDone(t *testing.T) {
	body := "\ufeffdata: " + js(New("choices", []any{New("index", 0, "delta", New("content", "done"), "finish_reason", "stop"), New("index", 1, "delta", New("content", "partial"))})) + "\n\n"
	if err := ReadSSE(context.Background(), strings.NewReader(body), func(*Object) error { return nil }); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal("Partial second choice accepted", err)
	}
	body += "data: " + js(New("choices", []any{New("index", 1, "delta", New(), "finish_reason", "stop")})) + "\n\n"
	if err := ReadSSE(context.Background(), strings.NewReader(body), func(*Object) error { return nil }); err != nil {
		t.Fatal("BOM or completed choices rejected", err)
	}
}

func TestTemplateSaveReconcilesAnAlreadyPublishedValue(t *testing.T) {
	root := t.TempDir()
	first, err := SaveTemplate("fixture/model", "{{ messages }}", true, "missing", root)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := SaveTemplate("fixture/model", "{{ messages }}", true, "missing", root)
	if err != nil || !j.DeepEqual(first, replay) {
		t.Fatalf("Accepted publication not recovered: %v %s", err, js(replay))
	}
	if _, err := SaveTemplate("fixture/model", "different", true, "missing", root); err == nil {
		t.Fatal("A distinct concurrent edit was overwritten")
	}
}

func TestRouterURLNormalization(t *testing.T) {
	for base, want := range map[string]string{
		"https://router.test/v1/":                   "https://router.test",
		"https://router.test/prefix/V1":             "https://router.test/prefix",
		"https://router.test/prefix/v1#fragment":    "https://router.test/prefix",
		"https://router.test/v1?key=value#fragment": "https://router.test",
	} {
		got, err := routerURL(base)
		if err != nil || got != want {
			t.Fatalf("%s: %s %v", base, got, err)
		}
	}
}

func TestAliasOrderMatchesConfiguredRows(t *testing.T) {
	rows := []any{New("alias", "second", "target", "physical"), New("alias", "first", "target", "physical"), New("alias", "second", "target", "physical")}
	values := AliasValues(New("physical", 8192), rows)
	if got := strings.Join(values.Keys(), ","); got != "physical,second,first" {
		t.Fatal("Alias order changed", got)
	}
}

func TestNonstreamTransportRetryPolicy(t *testing.T) {
	for _, c := range []struct {
		name      string
		status    int
		directive string
		disable   bool
		expected  int
	}{
		{"server retry", 500, "", false, 3},
		{"explicit zero", 500, "", true, 1},
		{"provider veto", 500, "false", false, 1},
		{"provider retry", 418, "true", false, 3},
		{"bad request", 400, "", false, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				io.Copy(io.Discard, r.Body)
				call := calls.Add(1)
				w.Header().Set("retry-after-ms", "0")
				w.Header().Set("x-should-retry", c.directive)
				if call < 3 {
					w.WriteHeader(c.status)
					io.WriteString(w, `{"error":{"message":"provider failed"}}`)
					return
				}
				io.WriteString(w, `{"choices":[{"message":{"content":"complete"},"finish_reason":"stop"}]}`)
			})))
			defer server.Close()
			input := inputRequest(server.URL, false)
			obj(input.Get("params")).Set("stream", false)
			if c.disable {
				obj(input.Get("options")).Set("maxRetries", 0)
			}
			var result any
			err := Execute(context.Background(), input, func(event *Object) error { result = event.Get("result"); return nil }, nil)
			if calls.Load() != int32(c.expected) {
				t.Fatalf("Attempts: %d != %d", calls.Load(), c.expected)
			}
			if c.expected == 3 && (err != nil || result == nil) {
				t.Fatalf("No recovered result: %v", err)
			}
			if c.expected == 1 && err == nil {
				t.Fatal("Failure swallowed")
			}
		})
	}
}
func TestNonstreamAcceptedHeadersDoNotReplayBrokenBody(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		io.Copy(io.Discard, r.Body)
		io.WriteString(w, `{"choices":`)
	})))
	defer server.Close()
	input := inputRequest(server.URL, false)
	obj(input.Get("params")).Set("stream", false)
	if err := Execute(context.Background(), input, func(*Object) error { return nil }, nil); err == nil {
		t.Fatal("Broken response accepted")
	}
	if calls.Load() != 1 {
		t.Fatal("Accepted invocation replayed")
	}
}

func TestBrokenAndCyclicAliasesDoNotInventModels(t *testing.T) {
	physical := New("physical", 8192)
	rows := []any{New("alias", "a", "target", "b"), New("alias", "b", "target", "a"), New("alias", "missing", "target", "gone")}
	if got := AliasValues(physical, rows); !j.DeepEqual(got, physical) {
		t.Fatal(js(got))
	}
}

func TestIdleSafeguardAlsoCoversAStalledUpload(t *testing.T) {
	sender, receiver := net.Pipe()
	defer sender.Close()
	defer receiver.Close()
	conn := idleConnection{Conn: sender, timeout: 20 * time.Millisecond}
	if _, err := conn.Write([]byte("stalled request")); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatal("Stalled upload has no idle safeguard", err)
	}
}
