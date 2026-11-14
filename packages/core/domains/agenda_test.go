package domains

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	epicure "github.com/aristath/go-epicure"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

type agendaClient struct {
	h     *Handler
	state *j.Object
}

func (c *agendaClient) step(q *j.Object) *j.Object {
	reply := c.h.privateCall(j.New("domain", "agenda", "request", q, "agenda", c.state))
	if state := objectValue(reply.Get("agenda")); state != nil {
		c.state = state
	}
	return reply
}
func (c *agendaClient) call(t *testing.T, q *j.Object) (any, error) {
	t.Helper()
	for range 4 {
		reply := c.step(q)
		if reply.Get("error") != nil {
			return nil, fmt.Errorf("%s", reply.Get("error"))
		}
		if reply.Get("next") != nil {
			continue
		}
		return nativeValue(j.Encode(reply.Get("result")))
	}
	t.Fatal("preparation did not converge")
	return nil, nil
}
func agendaApplication(t *testing.T, root string) *Handler {
	t.Helper()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := taskApplication(t, root, app, "user-1", nil)
	t.Cleanup(h.Close)
	return h
}
func TestAgendaGuardsSurviveOwnerReplacementAndLegitimateDeletion(t *testing.T) {
	for _, domain := range []string{"events"} {
		t.Run(domain, func(t *testing.T) {
			root := t.TempDir()
			h := agendaApplication(t, root)
			client := &agendaClient{h: h}
			directory := filepath.Join(root, "shared", domain)
			q := func(op string) *j.Object { return j.New("domain", domain, "directory", directory, "op", op) }
			input := j.New("title", "Original")
			if domain == "events" {
				input.Set("at", "2026-01-01")
			}
			create := q("create")
			create.Set("input", input)
			// Before the first mutation, the surviving client receives the native roots.
			first := client.step(create)
			if first.Get("next") == nil {
				t.Fatal("first mutation skipped observation handoff", first)
			}
			if _, err := os.Stat(filepath.Join(directory, "state.json")); err != nil {
				t.Fatal(err)
			}
			item, err := client.call(t, create)
			if err != nil || objectValue(item).Get("id") != float64(1) {
				t.Fatal(item, err)
			}
			input.Set("title", "Healthy")
			item, err = client.call(t, create)
			if err != nil || objectValue(item).Get("id") != float64(2) {
				t.Fatal(item, err)
			}
			path := filepath.Join(directory, "active/1.json")
			if domain == "events" {
				path = filepath.Join(directory, "items/0000/1.json")
			}
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if err = os.Remove(path); err != nil {
				t.Fatal(err)
			}
			h.Close()
			client.h = agendaApplication(t, root)
			get := q("get")
			get.Set("id", float64(1))
			if _, err = client.call(t, get); err == nil || !strings.Contains(err.Error(), "Known") {
				t.Fatal("known missing record became absence", err)
			}
			page := q("queryResult")
			page.Set("options", j.New("archived", "all"))
			result, err := client.call(t, page)
			if err != nil {
				t.Fatal(err)
			}
			if len(values(objectValue(result).Get("items"))) != 1 || len(values(objectValue(result).Get("warnings"))) != 1 {
				t.Fatal("healthy records or missing-record warning lost", result)
			}
			if err = os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err = client.call(t, get); err != nil {
				t.Fatal("restored record did not recover", err)
			}
			remove := q("delete")
			remove.Set("id", float64(1))
			if removed, err := client.call(t, remove); err != nil || removed != true {
				t.Fatal(removed, err)
			}
			client.h.Close()
			client.h = agendaApplication(t, root)
			if item, err := client.call(t, get); err != nil || item != nil {
				t.Fatal("legitimate deletion restored a known-record guard", item, err)
			}
			// Even an empty replacement root is unavailable, rather than a new store.
			client.h.Close()
			client.h = agendaApplication(t, root)
			if err = os.Rename(directory, directory+".offline"); err != nil {
				t.Fatal(err)
			}
			if err = os.Mkdir(directory, 0700); err != nil {
				t.Fatal(err)
			}
			get.Set("id", float64(2))
			if _, err = client.call(t, get); err == nil {
				t.Fatal("empty replacement root was initialized")
			}
			if _, err = os.Stat(filepath.Join(directory, "state.json")); !os.IsNotExist(err) {
				t.Fatal("replacement root was modified", err)
			}
			if err = os.Remove(directory); err != nil {
				t.Fatal(err)
			}
			if err = os.Rename(directory+".offline", directory); err != nil {
				t.Fatal(err)
			}
			if item, err := client.call(t, get); err != nil || objectValue(item).Get("title") != "Healthy" {
				t.Fatal("original source did not recover", item, err)
			}
		})
	}
}
func TestPublicAgendaMirrorsOriginalStorageBeforeMutation(t *testing.T) {
	root := t.TempDir()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	var state any
	guardBeforeMutation := false
	h := taskApplication(t, root, app, "user-1", func(_ context.Context, action, _ string, value any) (any, error) {
		if action != "domainObservations" {
			return nil, nil
		}
		if value == nil {
			return state, nil
		}
		state = value
		agenda := objectValue(objectValue(value).Get("agenda"))
		directories := objectValue(agenda.Get("events"))
		if directories.Has(filepath.Join(root, "shared/events")) {
			_, err := os.Stat(filepath.Join(root, "shared/events/items/0000/1.json"))
			if os.IsNotExist(err) {
				guardBeforeMutation = true
			}
		}
		return nil, nil
	})
	defer h.Close()
	response := httptest.NewRecorder()
	request := httptest.NewRequest("POST", "/api/events", bytes.NewBufferString(`{"title":"Guarded","at":"2026-01-01"}`))
	if !h.Serve(response, request, "user-1", false) || response.Code != 201 || !guardBeforeMutation {
		t.Fatal(response.Code, response.Body.String(), guardBeforeMutation)
	}
}
func TestNativeCalculationCancellationStopsOnlyItsProcess(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	directory := t.TempDir()
	pidPath := filepath.Join(directory, "pid")
	script := filepath.Join(directory, "calculate")
	if err := os.WriteFile(script, []byte(fmt.Sprintf("#!/bin/sh\nprintf '%%s' \"$$\" > '%s'\nexec sleep 60\n", pidPath)), 0700); err != nil {
		t.Fatal(err)
	}
	h.agenda.Calculator = script
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan *j.Object, 1)
	go func() {
		done <- h.privateCallContext(ctx, j.New("domain", "calendar", "requestId", "cancelled", "request", j.New("operation", "bounds", "events", []any{})))
	}()
	var pid int
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(pidPath)
		if err == nil {
			pid, _ = strconv.Atoi(string(data))
			if pid > 0 {
				break
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	if pid == 0 {
		t.Fatal("calculator never started")
	}
	cancel()
	select {
	case reply := <-done:
		if !strings.Contains(stringValue(reply.Get("error")), "cancelled") {
			t.Fatal(reply)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled calculator stayed active")
	}
	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatal("calculation process survived cancellation", pid, err)
	}
	client := &agendaClient{h: h}
	if item, err := client.call(t, j.New("domain", "todos", "directory", filepath.Join(h.root, "shared/todos"), "op", "create", "input", j.New("title", "Still usable"))); err != nil || objectValue(item).Get("id") != float64(1) {
		t.Fatal(item, err)
	}
}

type stalledCookingResponse struct {
	header  http.Header
	started chan struct{}
	release chan struct{}
}

func (w *stalledCookingResponse) Header() http.Header { return w.header }
func (w *stalledCookingResponse) WriteHeader(int)     {}
func (w *stalledCookingResponse) Write(data []byte) (int, error) {
	close(w.started)
	<-w.release
	return len(data), nil
}
func TestCookingAdmissionIncludesSlowResponsePublication(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	config, err := epicure.LoadConfig(filepath.Join(h.appRoot, "data/cooking.json"))
	if err != nil {
		t.Fatal(err)
	}
	engine, err := epicure.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	config.Limits.MaxConcurrentQueries = 1
	h.cooking.engine, h.cooking.config = engine, config
	input := `{"operation":"neighbors","args":{"ingredient":"rice","limit":1}}`
	blocked := &stalledCookingResponse{header: http.Header{}, started: make(chan struct{}), release: make(chan struct{})}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		h.Serve(blocked, httptest.NewRequest("POST", "/_clara/cooking", strings.NewReader(input)), "", true)
	}()
	defer func() { close(blocked.release); <-finished }()
	select {
	case <-blocked.started:
	case <-time.After(3 * time.Second):
		t.Fatal("response was never published")
	}
	response := httptest.NewRecorder()
	h.Serve(response, httptest.NewRequest("POST", "/_clara/cooking", strings.NewReader(input)), "", true)
	if !strings.Contains(response.Body.String(), "maxConcurrentQueries") {
		t.Fatal("slow publication bypassed the safeguard", response.Body.String())
	}
	response = httptest.NewRecorder()
	malformed := `{"operation":"find_pairings","args":{"ingredients":"rice"}}`
	h.Serve(response, httptest.NewRequest("POST", "/_clara/cooking", strings.NewReader(malformed)), "", true)
	if !strings.Contains(response.Body.String(), "decode cooking arguments") {
		t.Fatal("busy state hid the predecessor's argument error", response.Body.String())
	}
}

type countedCookingBody struct {
	io.Reader
	read int
}

func (r *countedCookingBody) Read(data []byte) (int, error) {
	n, err := r.Reader.Read(data)
	r.read += n
	return n, err
}
func TestCookingRequestIsBoundedBeforeJSONDecoding(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	config, err := epicure.LoadConfig(filepath.Join(h.appRoot, "data/cooking.json"))
	if err != nil {
		t.Fatal(err)
	}
	engine, err := epicure.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	config.Limits.MaxRequestBytes = 128
	h.cooking.engine, h.cooking.config = engine, config
	body := &countedCookingBody{Reader: strings.NewReader(strings.Repeat("x", 1024))}
	request := httptest.NewRequest("POST", "/_clara/cooking", io.NopCloser(body))
	response := httptest.NewRecorder()
	h.Serve(response, request, "", true)
	if body.read > 129 || !strings.Contains(response.Body.String(), "Cooking request exceeds configured byte safeguard") {
		t.Fatal("oversized body was parsed or fully buffered", body.read, response.Body.String())
	}
}

func TestCookingMalformedAndOversizedResultsDoNotBlockOtherQueries(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	call := func(input string) *httptest.ResponseRecorder {
		response := httptest.NewRecorder()
		h.Serve(response, httptest.NewRequest("POST", "/_clara/cooking", strings.NewReader(input)), "", true)
		return response
	}
	for _, input := range []string{`{"unknown":true}`, `{"operation":"neighbors"} {}`, `{"operation":"find_pairings","args":{"ingredients":"rice"}}`} {
		if response := call(input); !strings.Contains(response.Body.String(), `"error"`) {
			t.Fatal("malformed query was accepted", response.Body.String())
		}
	}
	small := `{"operation":"neighbors","args":{"ingredient":"rice","limit":1}}`
	if response := call(small); strings.Contains(response.Body.String(), `"error"`) {
		t.Fatal(response.Body.String())
	}
	result, err := h.queryCooking(context.Background(), cookingRequest{Operation: "neighbors", Args: json.RawMessage(`{"ingredient":"rice","limit":1}`)})
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	h.cooking.config.Limits.MaxResponseBytes = int64(len(data))
	if response := call(`{"operation":"neighbors","args":{"ingredient":"rice","limit":100}}`); !strings.Contains(response.Body.String(), "response exceeds configured byte safeguard") {
		t.Fatal("large result ignored the byte safeguard", response.Body.String())
	}
	if response := call(small); strings.Contains(response.Body.String(), `"error"`) {
		t.Fatal("a rejected result blocked a fitting query", response.Body.String())
	}
}

func TestCookingActiveCalculationCanBeCancelledWhileBusy(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	config, err := epicure.LoadConfig(filepath.Join(h.appRoot, "data/cooking.json"))
	if err != nil {
		t.Fatal(err)
	}
	engine, err := epicure.Open(config)
	if err != nil {
		t.Fatal(err)
	}
	config.Limits.MaxConcurrentQueries = 1
	h.cooking.engine, h.cooking.config = engine, config
	data, err := os.ReadFile(filepath.Join(config.ModelsDir, "balanced/vocab.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vocabulary map[string]int
	if err := json.Unmarshal(data, &vocabulary); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(vocabulary))
	for name := range vocabulary {
		names = append(names, name)
	}
	sort.Strings(names)
	input, err := json.Marshal(map[string]any{"operation": "dish_analysis", "args": map[string]any{"ingredients": names}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	finished := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response := httptest.NewRecorder()
		h.Serve(response, httptest.NewRequest("POST", "/_clara/cooking", bytes.NewReader(input)).WithContext(ctx), "", true)
		finished <- response
	}()
	deadline := time.Now().Add(3 * time.Second)
	for {
		h.cooking.Lock()
		active := h.cooking.active
		h.cooking.Unlock()
		if active == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("calculation was not admitted")
		}
		time.Sleep(time.Millisecond)
	}
	response := httptest.NewRecorder()
	h.Serve(response, httptest.NewRequest("POST", "/_clara/cooking", strings.NewReader(`{"operation":"neighbors","args":{"ingredient":"rice"}}`)), "", true)
	if !strings.Contains(response.Body.String(), "maxConcurrentQueries") {
		t.Fatal(response.Body.String())
	}
	cancel()
	select {
	case response := <-finished:
		if !strings.Contains(response.Body.String(), "Cooking operation cancelled") {
			t.Fatal(response.Body.String())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("busy state prevented cancellation")
	}
	response = httptest.NewRecorder()
	h.Serve(response, httptest.NewRequest("POST", "/_clara/cooking", strings.NewReader(`{"operation":"neighbors","args":{"ingredient":"rice","limit":1}}`)), "", true)
	if strings.Contains(response.Body.String(), `"error"`) {
		t.Fatal("cancellation blocked another caller", response.Body.String())
	}
}

func TestCanonicalHTTPAndLegacyEventClientsShareTheSameCache(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	client := &agendaClient{h: h}
	directory := filepath.Join(h.root, "shared/events")
	q := func(op string) *j.Object {
		return j.New("domain", "events", "op", op, "directory", directory, "handle", "surviving-node")
	}
	create := q("create")
	create.Set("input", j.New("title", "Before", "at", "2026-01-01"))
	if _, err := client.call(t, create); err != nil {
		t.Fatal(err)
	}
	read := q("queryResult")
	if _, err := client.call(t, read); err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	h.Serve(response, httptest.NewRequest("PATCH", "/api/events/1", strings.NewReader(`{"title":"After"}`)), "user-1", false)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	value, err := client.call(t, read)
	if err != nil {
		t.Fatal(err)
	}
	items := values(objectValue(value).Get("items"))
	if len(items) != 1 || objectValue(items[0]).Get("title") != "After" {
		t.Fatal("legacy cache hid a committed HTTP mutation", value)
	}
}

func TestAgendaCloseStopsPendingRuntimeAndCallbackReturns(t *testing.T) {
	for _, op := range []string{"executionRuntime", "executionReturn"} {
		t.Run(op, func(t *testing.T) {
			h := agendaApplication(t, t.TempDir())
			directory := filepath.Join(h.root, "unavailable")
			result := h.agenda.Dispatch(j.Encode(j.New("domain", "automations", "op", op, "callbackScope", "pending", "directory", directory, "id", directory+"\x00"+"11111111-1111-4111-8111-111111111111:answer", "value", "retained")))
			h.Close()
			select {
			case <-result:
			case <-time.After(3 * time.Second):
				t.Fatal("application shutdown left native work waiting for its departed host")
			}
		})
	}
}
