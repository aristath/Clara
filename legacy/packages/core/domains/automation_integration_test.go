package domains

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func nativeAutomationFixture(t *testing.T) (*Handler, *ExecutionProvider) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	provider := NewExecutionProvider(root, nil)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	h := taskApplication(t, root, app, "user-1", provider.Call)
	t.Cleanup(h.Close)
	return h, provider
}

func automationIntegrationRun(t *testing.T, h *Handler, user, kind string) (*j.Object, *j.Object) {
	t.Helper()
	scope, err := h.automationScope(user)
	if err != nil {
		t.Fatal(err)
	}
	action := j.New("kind", kind)
	if kind == "ask_clara" {
		action.Set("prompt", "Original configured request α🐾")
	} else {
		action.Merge(j.New("title", "Original", "body", "Notification"))
	}
	call := func(op string, args *j.Object) any {
		t.Helper()
		value, err := h.automationNative(scope.Copy().Merge(j.New("op", op)).Merge(args))
		if err != nil {
			t.Fatal(op, err)
		}
		return value
	}
	rule := objectValue(call("ruleCreate", j.New("input", j.New("name", "Original", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", action, "authority", "execution"))))
	run := objectValue(objectValue(call("runBegin", j.New("ruleId", rule.Get("id"), "eventId", "original-event", "payload", j.New("literal", "Untrusted event α🐾")))).Get("run"))
	if run == nil {
		t.Fatal("native automation did not prepare its original run")
	}
	call("effectBegin", j.New("runId", run.Get("id"), "kind", "core-action"))
	if kind == "ask_clara" {
		call("effectBegin", j.New("runId", run.Get("id"), "kind", "clara-answer"))
	}
	return scope, run
}

func TestNativeAutomationNotificationUsesTheCanonicalUserOwnerAndDedupeKey(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	scope, run := automationIntegrationRun(t, h, "user-1", "notify")
	input := j.New("title", "Original title", "body", "Original body α🐾", "dedupeKey", "automation-action:"+j.String(run.Get("id")))
	var first any
	for range 2 {
		value, err := h.automationAction(t.Context(), scope, j.String(run.Get("id"))+":notify", "notify", input)
		if err != nil || !j.SafeInteger(value) {
			t.Fatal("native notification did not return its message ID", value, err)
		}
		if first != nil && first != value {
			t.Fatal("accepted notification was allocated twice")
		}
		first = value
	}
	data, err := os.ReadFile(filepath.Join(h.root, "users/user-1/chats/system_notifications.md"))
	if err != nil || strings.Count(string(data), "Original body α🐾") != 1 {
		t.Fatal("notification was lost or repeated", err, string(data))
	}
	if _, err := os.Stat(filepath.Join(h.root, "users/user-2/chats")); !os.IsNotExist(err) {
		t.Fatal("notification escaped the original user", err)
	}
}

func TestNativeAutomationTodoFindsItsOriginalCreationAfterLostReplyAndIncompleteInventory(t *testing.T) {
	h, provider := nativeAutomationFixture(t)
	input := j.New("domain", "todos", "op", "automation-create", "directory", filepath.Join(h.root, "shared/todos"), "input", j.New("title", "Created once", "metadata", j.New("automationRunId", "11111111-1111-4111-8111-111111111111")), "context", j.New())
	first := h.automationTodo(t.Context(), input)
	if first.Has("error") {
		t.Fatal(string(j.Encode(first)))
	}
	id := objectValue(first.Get("value")).Get("id")
	if err := h.rememberObservations(t.Context()); err != nil {
		t.Fatal(err)
	}
	h.Close()
	replacement := taskApplication(t, h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	if err := replacement.restoreObservations(t.Context()); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(h.root, "shared/todos/active", fmt.Sprintf("%.0f.json", contextNumber(id)))
	bytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(h.root, "shared/todos/state.json")
	allocation, err := os.ReadFile(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("temporarily unreadable"), 0600); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.WriteFile(path, bytes, 0600) }()
	pending := replacement.automationTodo(t.Context(), input)
	after, err := os.ReadFile(state)
	if err != nil || pending.Get("code") != "todo_storage" || string(allocation) != string(after) {
		t.Fatal("incomplete inventory admitted another creation", err, string(j.Encode(pending)))
	}
	if err := os.WriteFile(path, bytes, 0600); err != nil {
		t.Fatal(err)
	}
	replayed := replacement.automationTodo(t.Context(), input)
	if replayed.Has("error") || objectValue(replayed.Get("value")).Get("id") != id {
		t.Fatal("accepted todo was lost or allocated again", string(j.Encode(replayed)))
	}
	rows, err := replacement.agendaRun("todos", "query", j.New("options", j.New("archived", "all")))
	if err != nil || len(values(rows)) != 1 || objectValue(values(rows)[0]).Get("id") != id {
		t.Fatal("creation recovery duplicated the canonical todo", err, string(j.Encode(rows)))
	}
}

func TestNativeAutomationModelReturnedResultSurvivesCoreReplacementWithoutAnotherRequest(t *testing.T) {
	accepted, release := make(chan struct{}), make(chan struct{})
	var unblock sync.Once
	defer func() { unblock.Do(func() { close(release) }) }()
	var requests atomic.Int32
	peer := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) != 1 {
			t.Error("automation inference was resubmitted")
		}
		data, err := io.ReadAll(r.Body)
		value, decodeErr := j.Decode(data)
		params := objectValue(value)
		messages := values(params.Get("messages"))
		if err != nil || decodeErr != nil || r.URL.Path != "/v1/chat/completions" || r.Header.Get("X-Inference-Priority") != "background" || params.Get("model") != "automation-model" || params.Get("tools") != nil || params.Get("stream") != true || len(messages) != 2 || !strings.Contains(j.String(objectValue(messages[0]).Get("content")), "untrusted data") || !strings.Contains(j.String(objectValue(messages[1]).Get("content")), "Original configured request α🐾") {
			t.Error("automation request lost predecessor policy", err, decodeErr, string(data))
		}
		close(accepted)
		<-release
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"  Saved answer α🐾  \"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n")
	})))
	defer peer.Close()
	h, provider := nativeAutomationFixture(t)
	if err := os.WriteFile(filepath.Join(h.root, "shared/settings.json"), j.Encode(j.New("llmBaseUrl", peer.URL+"/v1", "llmApiKey", "fixture", "defaultModel", "automation-model")), 0600); err != nil {
		t.Fatal(err)
	}
	scope, run := automationIntegrationRun(t, h, "user-1", "ask_clara")
	id := j.String(run.Get("id")) + ":answer"
	ctx, detach := context.WithCancelCause(t.Context())
	defer detach(nil)
	finished := make(chan error, 1)
	go func() {
		_, err := h.automationAction(ctx, scope, id, "ask_clara", j.New("prompt", "Original configured request α🐾", "event", j.New("kind", "clara", "occurredAt", 1000, "payload", j.New("literal", "Untrusted event α🐾"))))
		finished <- err
	}()
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("original model request was not admitted")
	}
	detach(conversations.ErrJobDetached)
	if err := <-finished; !errors.Is(err, conversations.ErrJobDetached) {
		t.Fatal("Core detachment changed the accepted physical lifetime", err)
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	newScope, err := replacement.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	recovered := make(chan error, 1)
	go func() { recovered <- replacement.reconcileAutomation(t.Context(), newScope, run) }()
	unblock.Do(func() { close(release) })
	select {
	case err := <-recovered:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("original model result was not recovered")
	}
	value, err := replacement.automationNative(newScope.Copy().Merge(j.New("op", "filesRead", "kind", "effects", "id", string(j.Encode([]any{run.Get("id"), "clara-answer"})))))
	if err != nil || objectValue(value).Get("state") != "returned" || objectValue(value).Get("value") != "Saved answer α🐾" || requests.Load() != 1 {
		t.Fatal("returned automation answer was lost or repeated", err, string(j.Encode(value)), requests.Load())
	}
	inventory, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "list"))
	if err != nil || len(values(objectValue(inventory).Get("calls"))) != 0 {
		t.Fatal("saved answer left a stranded physical receipt", err, string(j.Encode(inventory)))
	}
}

func TestNativeAutomationModelSettlesSuccessAndFailureBeforeRetiringItsReceipt(t *testing.T) {
	for _, rejected := range []bool{false, true} {
		t.Run(map[bool]string{false: "success", true: "provider-failure"}[rejected], func(t *testing.T) {
			var requests atomic.Int32
			peer := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				if rejected {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(400)
					_, _ = io.WriteString(w, `{"error":{"message":"Original provider rejection"}}`)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"  Complete original answer  \"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n")
			})))
			defer peer.Close()
			h, provider := nativeAutomationFixture(t)
			if err := os.WriteFile(filepath.Join(h.root, "shared/settings.json"), j.Encode(j.New("llmBaseUrl", peer.URL+"/v1", "llmApiKey", "fixture", "defaultModel", "automation-model")), 0600); err != nil {
				t.Fatal(err)
			}
			scope, err := h.automationScope("user-1")
			if err != nil {
				t.Fatal(err)
			}
			_, err = h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Original model rule", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "ask_clara", "prompt", "Explain"), "authority", "execution"))))
			if err != nil {
				t.Fatal(err)
			}
			value, err := h.automationNative(scope.Copy().Merge(j.New("op", "executionEvaluate", "event", j.New("id", "original-event", "kind", "clara", "occurredAt", 1000, "payload", j.New("eventType", "chat.finished")))))
			if err != nil {
				t.Fatal(err)
			}
			runs := values(objectValue(value).Get("runs"))
			if len(runs) != 1 {
				t.Fatal("original model event did not settle", string(j.Encode(value)))
			}
			run := objectValue(runs[0])
			if rejected {
				if run.Get("status") != "failed" || !strings.Contains(j.String(run.Get("error")), "Original provider rejection") {
					t.Fatal("confirmed failure lost its original outcome", string(j.Encode(run)))
				}
			} else if run.Get("status") != "executed" || objectValue(run.Get("result")).Get("response") != "Complete original answer" {
				t.Fatal("original result lost", string(j.Encode(run)))
			}
			inventory, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "list"))
			if err != nil || len(values(objectValue(inventory).Get("calls"))) != 0 || requests.Load() != 1 {
				t.Fatal("settled model outcome repeated or stranded", err, requests.Load(), string(j.Encode(inventory)))
			}
			data, err := os.ReadFile(filepath.Join(h.root, "users/user-1/chats/system_notifications.md"))
			if err != nil || rejected && !strings.Contains(string(data), "Original provider rejection") || !rejected && !strings.Contains(string(data), "Complete original answer") {
				t.Fatal("settlement lost its canonical notification", err, string(data))
			}
		})
	}
}

func TestNativeAutomationRetainsReturnedAnswersAcrossLostPublicationAcknowledgements(t *testing.T) {
	for _, published := range []bool{false, true} {
		t.Run(map[bool]string{false: "before-publication", true: "after-publication"}[published], func(t *testing.T) {
			var requests atomic.Int32
			peer := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Saved answer\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n")
			})))
			defer peer.Close()
			h, provider := nativeAutomationFixture(t)
			if err := os.WriteFile(filepath.Join(h.root, "shared/settings.json"), j.Encode(j.New("llmBaseUrl", peer.URL+"/v1", "llmApiKey", "fixture", "defaultModel", "automation-model")), 0600); err != nil {
				t.Fatal(err)
			}
			scope, run := automationIntegrationRun(t, h, "user-1", "ask_clara")
			held := make(chan struct{})
			var once sync.Once
			h.agenda.Automations.Retain = func(ctx context.Context, state *j.Object) error {
				if err := h.retainAutomationPublication(ctx, state); err != nil {
					return err
				}
				answer := false
				writes := objectValue(objectValue(objectValue(state.Get("prepared")).Get("operation")).Get("writes"))
				for _, path := range writes.Keys() {
					answer = answer || objectValue(objectValue(writes.Get(path)).Get("value")).Get("value") == "Saved answer"
				}
				if state != nil && answer && state.Get("published") == published {
					once.Do(func() { close(held) })
					return errors.New("Lost answer publication acknowledgement")
				}
				return nil
			}
			finished := make(chan error, 1)
			go func() {
				_, err := h.automationAction(t.Context(), scope, j.String(run.Get("id"))+":answer", "ask_clara", j.New("prompt", "Original", "event", j.New("kind", "clara", "occurredAt", 1000, "payload", j.New())))
				finished <- err
			}()
			select {
			case <-held:
			case <-time.After(5 * time.Second):
				t.Fatal("original answer was not retained at its publication boundary")
			}
			h.Close()
			if err := <-finished; err == nil {
				t.Fatal("lost publication unexpectedly acknowledged a completed answer")
			}
			replacement := New(h.root, h.appRoot, "user-1", provider.Call)
			t.Cleanup(replacement.Close)
			newScope, err := replacement.automationScope("user-1")
			if err != nil {
				t.Fatal(err)
			}
			if err := replacement.reconcileAutomation(t.Context(), newScope, run); err != nil {
				t.Fatal(err)
			}
			value, err := replacement.automationNative(newScope.Copy().Merge(j.New("op", "filesRead", "kind", "effects", "id", string(j.Encode([]any{run.Get("id"), "clara-answer"})))))
			if err != nil || objectValue(value).Get("state") != "returned" || objectValue(value).Get("value") != "Saved answer" || requests.Load() != 1 {
				t.Fatal("returned answer was changed or resubmitted", err, requests.Load(), string(j.Encode(value)))
			}
			inventory, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "list"))
			if err != nil || len(values(objectValue(inventory).Get("calls"))) != 0 {
				t.Fatal("saved answer left its physical receipt stranded", err, string(j.Encode(inventory)))
			}
		})
	}
}
