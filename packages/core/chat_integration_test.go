package core

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestChatApplicationOwnsPOSTAndIsolatesEphemeralReplay(t *testing.T) {
	var requests, forwarded atomic.Int32
	root := t.TempDir()
	nativeFile := filepath.Join(root, "http-tool-note.txt")
	if err := os.WriteFile(nativeFile, []byte("Native HTTP tool result"), 0600); err != nil {
		t.Fatal(err)
	}
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/token-count" {
			authJSON(w, 200, j.New("tokens", 128, "contextWindow", 200000))
			return
		}
		if r.URL.Path == "/api/models" {
			authJSON(w, 200, []any{j.New("id", "cutover-model", "context", 200000)})
			return
		}
		if r.URL.Path == "/api/aliases" {
			authJSON(w, 200, []any{})
			return
		}
		data, err := io.ReadAll(r.Body)
		value, decodeErr := j.Decode(data)
		if err != nil || decodeErr != nil || r.Method != "POST" || obj(value).Get("model") != "cutover-model" || r.Header.Get("x-inference-priority") != "interactive" {
			t.Error("public chat changed the native model request", r.URL, string(data), err, decodeErr)
			w.WriteHeader(400)
			return
		}
		n := requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		if n == 2 {
			call := j.New("index", 0, "id", "public-native-tool", "type", "function", "function", j.New("name", "read_file", "arguments", string(j.Encode(j.New("path", nativeFile)))))
			fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("tool_calls", []any{call}), "finish_reason", "tool_calls")})))
			return
		}
		if n == 3 && (!strings.Contains(string(data), `"tool_call_id":"public-native-tool"`) || !strings.Contains(string(data), "Native HTTP tool result")) {
			t.Error("public tool result did not reach the original native model loop", string(data))
		}
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("content", "Native public answer."))})))
	}))
	t.Cleanup(model.Close)
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_clara/effects" {
			forwarded.Add(1)
			http.Error(w, "unexpected legacy route", 502)
			return
		}
		data, _ := io.ReadAll(r.Body)
		value, err := j.Decode(data)
		if err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		input := obj(value)
		args := obj(input.Get("args"))
		var reply any
		switch input.Get("action") {
		case "authObservations", "domainObservations", "seedSoul", "settingsDeviceApplied":
			// Remaining host callbacks carry observations or service notifications.
		case "jobProvider":
			if args.Get("command") != "list" || args.Get("host") == "foreign" {
				t.Error("public chat delegated execution or trusted a body selector", string(data))
			}
			reply = j.New("host", "http-chat-fixture", "calls", []any{})
		case "conversationContext":
			reply = j.New("directory", filepath.Join(root, "users", j.String(input.Get("userId")), "chats"), "executionHost", "http-chat-fixture", "notify", false)
		case "sounds":
			// This fixture supplies both native execution and legacy callback URLs.
			if args.Get("op") != "context" {
				t.Error("chat attempted a physical sound action", string(data))
			}
			reply = j.New("result", j.New("sounds", []any{}, "presets", []any{}))
		case "contextProvider":
			switch args.Get("provider") {
			case "mcp-pool":
				reply = j.New("handles", []any{}, "states", []any{})
			case "chat-run", "agent-work-change", "sent-context", "image-catalog", "presence-dates":
			default:
				t.Error("unexpected legacy context capability", string(data))
			}
		default:
			t.Error("chat execution reached an unexpected legacy capability", string(data))
		}
		authJSON(w, 200, j.New("value", reply))
	}))
	t.Cleanup(legacy.Close)
	upstream, _ := url.Parse(legacy.URL)
	appRoot, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	app := NewApplication(root, appRoot, "user-1", credential(t), upstream, upstream)
	t.Cleanup(app.Close)
	if reply := app.authentication.owner.Call("saveProfiles", j.New("profiles", []any{j.New("id", "user-1", "label", "John"), j.New("id", "user-2", "label", "Mary")})); reply.Has("error") {
		t.Fatal(reply.Get("error"))
	}
	cookies := map[string]string{}
	for _, user := range []string{"user-1", "user-2"} {
		login := nativeRequest(app, "POST", "/api/auth/login", string(j.Encode(j.New("userId", user, "pin", "0000"))), "")
		if login.Code != 200 {
			t.Fatal(login.Code, login.Body.String())
		}
		cookies[user] = responseCookie(login)
	}
	// Configure the same native owner through its existing private setup API;
	// the public audio/settings editor is outside this chat boundary fixture.
	setup := j.New("domain", "settings", "op", "save-device", "user", "user-2", "callId", "chat-model-setup", "value", j.New("llmBaseUrl", model.URL+"/v1", "defaultModel", "cutover-model", "contextSize", 200000, "mcpServers", []any{}, "memoryContext", j.New("enabled", false)))
	for {
		response := httptest.NewRecorder()
		if !app.domains.Serve(response, httptest.NewRequest("POST", "/_clara/domains", strings.NewReader(string(j.Encode(setup)))), "user-2", true) {
			t.Fatal("native setup fell through")
		}
		value, err := j.Decode(response.Body.Bytes())
		reply := obj(obj(value).Get("value"))
		if err != nil || response.Code != 200 || reply.Has("error") {
			t.Fatal("native settings setup failed", response.Body.String(), err)
		}
		if setup = obj(reply.Get("next")); setup == nil {
			break
		}
	}
	if anonymous := nativeRequest(app, "POST", "/api/chat", string(j.Encode(j.New("messages", []any{}))), ""); anonymous.Code != 401 {
		t.Fatal("anonymous chat bypassed authentication", anonymous.Code, anonymous.Body.String())
	}
	if invalid := nativeRequest(app, "POST", "/api/chat", string(j.Encode(j.New("messages", "invalid"))), cookies["user-2"]); invalid.Code != 400 || requests.Load() != 0 {
		t.Fatal("invalid public chat reached model execution", invalid.Code, invalid.Body.String(), requests.Load())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	body := j.New("messages", []any{j.New("role", "user", "content", "Please answer.")}, "user", "user-1", "userId", "user-1", "directory", "/foreign", "executionHost", "foreign", "source", j.New("root", "/foreign"))
	r := httptest.NewRequest("POST", "http://public.example/api/chat", strings.NewReader(string(j.Encode(body)))).WithContext(ctx)
	r.RemoteAddr = "192.0.2.1:5555"
	r.Header.Set("Cookie", cookies["user-2"])
	response := httptest.NewRecorder()
	app.ServeHTTP(response, r)
	id := response.Header().Get("X-Chat-Run-Id")
	if response.Code != 200 || id == "" || !strings.HasPrefix(response.Header().Get("Content-Type"), "application/x-ndjson") || !strings.Contains(response.Body.String(), "Native public answer.") || !strings.Contains(response.Body.String(), "stream_end") {
		t.Fatal("public POST did not use native launch and streaming", response.Code, response.Header(), response.Body.String())
	}
	query := "/api/chat?" + url.Values{"runId": {id}}.Encode()
	replay := nativeRequest(app, "GET", query, "", cookies["user-2"])
	if replay.Code != 200 || replay.Body.String() != response.Body.String() || replay.Header().Get("X-Chat-Run-Id") != id {
		t.Fatal("reconnect changed the accepted ephemeral replay", replay.Code, replay.Body.String())
	}
	if foreign := nativeRequest(app, "GET", query, "", cookies["user-1"]); foreign.Code != 204 || foreign.Body.Len() != 0 {
		t.Fatal("body selectors moved the run out of its authenticated profile", foreign.Code, foreign.Body.String())
	}
	for _, user := range []string{"user-1", "user-2"} {
		entries, err := os.ReadDir(filepath.Join(root, "users", user, "chats"))
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".md") {
				t.Fatal("ephemeral chat created a conversation", user, entry.Name())
			}
		}
	}
	if requests.Load() != 1 || forwarded.Load() != 0 {
		t.Fatal("native chat repeated inference or fell through to legacy", requests.Load(), forwarded.Load())
	}
	toolRequest := httptest.NewRequest("POST", "http://public.example/api/chat", strings.NewReader(`{"messages":[{"role":"user","content":"Read the requested file."}]}`)).WithContext(ctx)
	toolRequest.RemoteAddr = "192.0.2.1:5555"
	toolRequest.Header.Set("Cookie", cookies["user-2"])
	toolResponse := httptest.NewRecorder()
	app.ServeHTTP(toolResponse, toolRequest)
	wire := toolResponse.Body.String()
	if toolResponse.Code != 200 || strings.Count(wire, `"type":"tool_call"`) != 1 || strings.Count(wire, `"type":"tool_result"`) != 1 || !strings.Contains(wire, "Native public answer.") || requests.Load() != 3 || forwarded.Load() != 0 {
		t.Fatal("assembled HTTP tool loop did not use the native job supervisor exactly once", toolResponse.Code, wire, requests.Load(), forwarded.Load())
	}
}
