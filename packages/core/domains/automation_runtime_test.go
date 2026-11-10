package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeAutomationRuntimeConsumesActivityWithoutNodeAndKeepsProfileVisibility(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	scopes, rules := map[string]*j.Object{}, map[string]*j.Object{}
	for _, user := range []string{"user-1", "user-2"} {
		scope, err := h.automationScope(user)
		if err != nil {
			t.Fatal(err)
		}
		scopes[user] = scope
		value, err := h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Observe native activity", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "record"), "authority", "observation"))))
		if err != nil {
			t.Fatal(err)
		}
		rules[user] = objectValue(value)
	}
	h.StartAutomations()
	h.StartAutomations() // One supervisor and one subscription per profile.
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	envelope := h.publishRunActivity(ctx, "user-1", "original-native-activity", j.New("type", "chat.finished", "userId", "user-1", "literal", "Private original α🐾"), true)
	id := "clara:" + j.String(envelope.Get("publicationId"))
	deadline := time.Now().Add(5 * time.Second)
	for {
		value, err := h.automationNative(scopes["user-1"].Copy().Merge(j.New("op", "findRun", "ruleId", rules["user-1"].Get("id"), "eventId", id)))
		if err != nil {
			t.Fatal(err)
		}
		if run := objectValue(value); run != nil && run.Get("status") == "observed" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("native activity never reached the existing rule evaluator", string(j.Encode(value)))
		}
		time.Sleep(time.Millisecond)
	}
	other, err := h.automationNative(scopes["user-2"].Copy().Merge(j.New("op", "findRun", "ruleId", rules["user-2"].Get("id"), "eventId", id)))
	if err != nil || other != nil {
		t.Fatal("private automation event crossed profiles", err, string(j.Encode(other)))
	}
	h.automationService.mu.Lock()
	if len(h.automationService.subs) != 2 {
		t.Error("native startup duplicated or omitted a profile consumer")
	}
	h.automationService.mu.Unlock()
	h.StopAutomations()
	h.activity.mu.Lock()
	if len(h.activity.subscribers) != 0 {
		t.Fatal("stopped automation bridge left activity consumers behind")
	}
	h.activity.mu.Unlock()
	h.StartAutomations()
	if h.automationService == nil {
		t.Fatal("quiesced automation service could not resume")
	}
	h.StopAutomations()
}

// Transferred from the TS runtime contract: a missing known profile must keep
// its shared event pending while healthy profiles and private sources continue.
func TestNativeAutomationRuntimeKeepsUnavailableUsersPendingWithoutBlockingHealthyWork(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	for _, user := range []string{"user-1", "user-2"} {
		scope, err := h.automationScope(user)
		if err != nil {
			t.Fatal(err)
		}
		_, err = h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Shared", "trigger", j.New("kind", "todo", "event", "created"), "action", j.New("kind", "notify", "title", "Shared", "body", "Shared source continued"), "authority", "execution"))))
		if err != nil {
			t.Fatal(err)
		}
		if user == "user-1" {
			_, err = h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Healthy", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "notify", "title", "Healthy", "body", "Private source continued"), "authority", "execution"))))
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	directory := filepath.Join(h.root, "users/user-2/automations")
	held := directory + "-offline"
	if err := os.Rename(directory, held); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := os.Stat(held); err == nil {
			_ = os.Rename(held, directory)
		}
	}()
	if _, err := h.agendaRun("todos", "create", j.New("input", j.New("title", "Original shared todo"))); err != nil {
		t.Fatal(err)
	}
	h.StartAutomations()
	wait := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				pending, err := h.agendaRun("todos", "pending", j.New("at", float64(time.Now().Add(time.Hour).UnixMilli())))
				t.Log("pending shared events", err, string(j.Encode(pending)))
				for _, user := range []string{"user-1", "user-2"} {
					for _, kind := range []string{"runs", "effects"} {
						value, err := h.automationNative(h.rawAutomationScope(user).Merge(j.New("op", "filesMetadata", "kind", kind)))
						t.Log(user, kind, err, string(j.Encode(value)))
					}
				}
				t.Fatal("independent native source did not progress")
			}
			time.Sleep(time.Millisecond)
		}
	}
	contains := func(user, text string) bool {
		data, _ := os.ReadFile(filepath.Join(h.root, "users", user, "chats/system_notifications.md"))
		return strings.Contains(string(data), text)
	}
	wait(func() bool { return contains("user-1", "Shared source continued") })
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("missing known profile was initialized as an empty store", err)
	}
	pending, err := h.agendaRun("todos", "pending", j.New("at", float64(time.Now().UnixMilli())))
	if err != nil || len(values(pending)) != 1 {
		t.Fatal("shared event was acknowledged before the unavailable profile accepted it", err, string(j.Encode(pending)))
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	h.publishRunActivity(ctx, "user-1", "healthy-private", j.New("type", "chat.finished", "userId", "user-1"), true)
	wait(func() bool { return contains("user-1", "Private source continued") })
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	h.wakeAutomations(true)
	wait(func() bool { return contains("user-2", "Shared source continued") })
	wait(func() bool {
		pending, err := h.agendaRun("todos", "pending", j.New("at", float64(time.Now().UnixMilli())))
		return err == nil && len(values(pending)) == 0
	})
	data, err := os.ReadFile(filepath.Join(h.root, "users/user-1/chats/system_notifications.md"))
	if err != nil || strings.Count(string(data), "Shared source continued") != 1 {
		t.Fatal("repair replayed the healthy profile's confirmed notification", err, string(data))
	}
	h.StopAutomations()
}

func TestNativeAutomationAttachesANewProfilesConsumerBeforeItsFirstPublication(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	h.StartAutomations()
	scope, err := h.automationScope("new-user")
	if err != nil {
		t.Fatal(err)
	}
	value, err := h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "First private event", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "record"), "authority", "observation"))))
	if err != nil {
		t.Fatal(err)
	}
	rule := objectValue(value)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	envelope := h.publishRunActivity(ctx, "new-user", "first-event", j.New("type", "chat.finished", "userId", "new-user"), true)
	// Publication acknowledgement itself proves the first event was persisted;
	// no timer or scheduler refresh is needed to protect it.
	accepted, err := h.automationNative(scope.Copy().Merge(j.New("op", "eventHas", "id", "clara:"+j.String(envelope.Get("publicationId")))))
	if err != nil || accepted != true || ctx.Err() != nil {
		t.Fatal("first activity was acknowledged before its new profile accepted it", err, accepted, ctx.Err(), rule.Get("id"))
	}
	h.StopAutomations()
}

func TestNativeAutomationTimerFiresOnceDespiteRepeatedNativeRescheduling(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	scope, err := h.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(500 * time.Millisecond).UTC().Truncate(time.Millisecond)
	value, err := h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Timer", "trigger", j.New("kind", "time", "at", j.New("year", at.Year(), "month", int(at.Month()), "day", at.Day(), "hour", at.Hour(), "minute", at.Minute(), "second", at.Second(), "millisecond", at.Nanosecond()/1000000, "timeZone", "UTC")), "action", j.New("kind", "notify", "title", "Timer", "body", "Native timer due"), "authority", "execution"))))
	if err != nil {
		t.Fatal(err)
	}
	rule := objectValue(value)
	h.StartAutomations()
	deadline := time.Now().Add(10 * time.Second)
	for {
		value, err = h.automationNative(scope.Copy().Merge(j.New("op", "runList", "ruleId", rule.Get("id"))))
		if err != nil {
			t.Fatal(err)
		}
		if len(values(value)) == 1 && objectValue(values(value)[0]).Get("status") == "executed" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("nearest native timer did not fire", string(j.Encode(value)))
		}
		time.Sleep(time.Millisecond)
	}
	if time.Now().Before(at) {
		t.Fatal("timer ran before its original due time")
	}
	for range 5 {
		h.wakeAutomations(true)
	}
	h.StopAutomations()
	value, err = h.automationNative(scope.Copy().Merge(j.New("op", "runList", "ruleId", rule.Get("id"))))
	want := "time:" + j.String(rule.Get("id")) + ":" + j.String(float64(at.UnixMilli()))
	if err != nil || len(values(value)) != 1 || objectValue(values(value)[0]).Get("triggerEventId") != want {
		t.Fatal("rescheduling changed or repeated the original timer identity", err, string(j.Encode(value)), want)
	}
	data, err := os.ReadFile(filepath.Join(h.root, "users/user-1/chats/system_notifications.md"))
	if err != nil || strings.Count(string(data), "Native timer due") != 1 {
		t.Fatal("rescheduling repeated a confirmed timer action", err, string(data))
	}
}

func TestNativeAutomationStopDuringRestorationCannotStartALateRuntime(t *testing.T) {
	h, provider := nativeAutomationFixture(t)
	scope, err := h.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	value, err := h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Retained admission", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "notify", "title", "Retained", "body", "Original pending activity"), "authority", "execution"))))
	if err != nil {
		t.Fatal(err)
	}
	rule := objectValue(value)
	_, err = h.automationNative(scope.Copy().Merge(j.New("op", "eventEnqueue", "event", j.New("id", "original-pending", "kind", "clara", "occurredAt", float64(time.Now().UnixMilli()), "payload", j.New("eventType", "chat.finished")))))
	if err != nil {
		t.Fatal(err)
	}
	if err := h.rememberObservations(t.Context()); err != nil {
		t.Fatal(err)
	}
	h.Close()
	entered, release := make(chan struct{}), make(chan struct{})
	var enterOnce, releaseOnce sync.Once
	defer func() { releaseOnce.Do(func() { close(release) }) }()
	replacement := New(h.root, h.appRoot, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" && args == nil {
			enterOnce.Do(func() { close(entered) })
			<-release
		}
		return provider.Call(ctx, action, user, args)
	})
	t.Cleanup(replacement.Close)
	replacement.StartAutomations()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("replacement did not enter restoration")
	}
	service := replacement.automationService
	stopped := make(chan struct{})
	go func() { replacement.StopAutomations(); close(stopped) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		service.mu.Lock()
		quiesced := service.stopped
		service.mu.Unlock()
		if quiesced {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("stop did not quiesce the restoring service")
		}
		time.Sleep(time.Millisecond)
	}
	releaseOnce.Do(func() { close(release) })
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("a late runtime was admitted after stop")
	}
	value, err = replacement.automationNative(scope.Copy().Merge(j.New("op", "findRun", "ruleId", rule.Get("id"), "eventId", "original-pending")))
	if err != nil || value != nil {
		t.Fatal("stopped service executed pending activity", err, string(j.Encode(value)))
	}
	replacement.StartAutomations()
	deadline = time.Now().Add(5 * time.Second)
	for {
		value, err = replacement.automationNative(scope.Copy().Merge(j.New("op", "findRun", "ruleId", rule.Get("id"), "eventId", "original-pending")))
		if err == nil && objectValue(value).Get("status") == "executed" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("explicit resume lost the original pending activity", err, string(j.Encode(value)))
		}
		time.Sleep(time.Millisecond)
	}
	replacement.StopAutomations()
}

func TestNativeAutomationDiscoversNewProfilesBeforeAcknowledgingSharedSources(t *testing.T) {
	for _, domain := range []string{"todos", "events"} {
		t.Run(domain, func(t *testing.T) {
			h, _ := nativeAutomationFixture(t)
			h.StartAutomations()
			scope, err := h.automationScope("new-user")
			if err != nil {
				t.Fatal(err)
			}
			kind := map[string]string{"todos": "todo", "events": "calendar"}[domain]
			value, err := h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "New profile", "trigger", j.New("kind", kind, "event", "created"), "action", j.New("kind", "record"), "authority", "observation"))))
			if err != nil {
				t.Fatal(err)
			}
			rule := objectValue(value)
			input := j.New("title", "After new profile")
			if domain == "events" {
				input.Set("at", "2026-11-10T12:00")
			}
			if _, err := h.agendaRun(domain, "create", j.New("input", input)); err != nil {
				t.Fatal(err)
			}
			h.wakeAutomations(true)
			deadline := time.Now().Add(5 * time.Second)
			for {
				rows, err := h.automationNative(scope.Copy().Merge(j.New("op", "runList", "ruleId", rule.Get("id"))))
				if err != nil {
					t.Fatal(err)
				}
				pending, err := h.agendaRun(domain, "pending", j.New("at", float64(time.Now().UnixMilli())))
				if err != nil {
					t.Fatal(err)
				}
				if len(values(rows)) == 1 && objectValue(values(rows)[0]).Get("status") == "observed" && len(values(pending)) == 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("shared source was lost before new profile admission", string(j.Encode(rows)), string(j.Encode(pending)))
				}
				time.Sleep(time.Millisecond)
			}
			h.StopAutomations()
		})
	}
}

func TestNativeAutomationActivityOutageRetainsItsSubscriptionAndOriginalPublication(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	scope, err := h.automationScope("user-1")
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.automationNative(scope.Copy().Merge(j.New("op", "ruleCreate", "input", j.New("name", "Private activity", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "record"), "authority", "observation"))))
	if err != nil {
		t.Fatal(err)
	}
	h.StartAutomations()
	directory := filepath.Join(h.root, "users/user-1/automations/events")
	held := directory + "-offline"
	if err := os.Rename(directory, held); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := os.Stat(held); err == nil {
			_ = os.Rename(held, directory)
		}
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	returned := make(chan *j.Object, 1)
	go func() {
		returned <- h.publishRunActivity(ctx, "user-1", "outage-publication", j.New("type", "chat.finished", "userId", "user-1", "runId", "original"), true)
	}()
	select {
	case <-returned:
		t.Fatal("activity was acknowledged before its outbox accepted it")
	case <-time.After(20 * time.Millisecond):
	}
	h.automationService.mu.Lock()
	consumer := h.automationService.subs["user-1"]
	h.automationService.mu.Unlock()
	if consumer == nil {
		t.Fatal("outbox failure discarded its activity subscription")
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	var original *j.Object
	select {
	case original = <-returned:
	case <-ctx.Done():
		t.Fatal("original publication did not recover after storage repair")
	}
	healthy := h.publishRunActivity(ctx, "user-1", "after-repair", j.New("type", "chat.finished", "userId", "user-1", "runId", "healthy"), true)
	h.StopAutomations()
	for _, envelope := range []*j.Object{original, healthy} {
		value, err := h.automationNative(scope.Copy().Merge(j.New("op", "filesRead", "kind", "events", "id", "clara:"+j.String(envelope.Get("publicationId")))))
		if err != nil || objectValue(objectValue(objectValue(value).Get("event")).Get("payload")).Get("runId") != objectValue(envelope.Get("event")).Get("runId") {
			t.Fatal("storage repair lost the accepted publication", err, string(j.Encode(value)))
		}
	}
}
