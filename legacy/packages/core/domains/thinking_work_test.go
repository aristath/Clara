package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	conversations "github.com/aristath/go-conversations"
	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Observe the real bounded wake channel without starting unrelated timers or
// adding a production counter merely for predecessor callback-count assertions.
func thinkingWakeFixture(h *Handler) func() float64 {
	_, cancel := context.WithCancelCause(h.done)
	s := &thinkingRuntime{cancel: cancel, stop: make(chan struct{}), done: make(chan struct{})}
	for i := range s.wake {
		s.wake[i] = make(chan struct{}, 1)
	}
	close(s.done)
	h.thinking = s
	return func() float64 { return float64(len(s.wake[0])) }
}

func seedThinkingChat(t *testing.T, h *Handler, user, id string, meta *j.Object, at float64) {
	t.Helper()
	directory := filepath.Join(h.root, "users", user, "chats")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	chat := thoughtChat(id, meta, []any{j.New("id", float64(1), "session_id", id, "role", "user", "created_at", at, "finalized_at", at, "state", "final", "content", j.New("version", float64(3), "parts", []any{j.New("type", "text", "text", "Original conversation")}, "actions", j.New()))})
	if _, err := conversations.Write(directory, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
}

func TestThinkingBusyUsesNativeHistoryAndExcludesPrivateStreams(t *testing.T) {
	h, _, _ := nativeManualFixture(t, `await finish({ok:true})`)
	seedThinkingChat(t, h, "user-1", "foreground", j.New(), 4000)
	seedThinkingChat(t, h, "clara", "private-thought", j.New("system", j.New("kind", "inner_thought", "ownerUserId", "clara")), 9000)
	seedThinkingChat(t, h, "user-1", "system_notifications", j.New(), 10000)
	state, err := h.agentBusyState(context.Background(), 5000, 2000)
	if err != nil || state.Get("busy") != true || !j.DeepEqual(state.Get("recentChat"), j.New("latestMessageAt", float64(4000), "busyUntil", float64(6000), "remainingMs", float64(1000))) {
		t.Fatal(state, err)
	}
	inner := h.beginAgentWork("inner", "private")
	defer inner()
	state, err = h.agentBusyState(context.Background(), 7000, 2000)
	if err != nil || state.Get("busy") != false || objectValue(state.Get("recentChat")).Get("busyUntil") != nil {
		t.Fatal(state, err)
	}
	chat := h.beginAgentWork("chat", "public")
	defer chat()
	state, err = h.agentBusyState(context.Background(), 7000, 0)
	if err != nil || state.Get("busy") != true {
		t.Fatal(state, err)
	}
}

func TestThinkingBusyRetainsUnavailableKnownHistory(t *testing.T) {
	h, _, _ := nativeManualFixture(t, `await finish({ok:true})`)
	seedThinkingChat(t, h, "user-1", "foreground", j.New(), 4000)
	if _, err := h.agentBusyState(context.Background(), 5000, 2000); err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(h.root, "users", "user-1", "chats")
	held := directory + "-unavailable"
	if err := os.Rename(directory, held); err != nil {
		t.Fatal(err)
	}
	if _, err := h.agentBusyState(context.Background(), 7000, 2000); err == nil {
		t.Fatal("Unavailable history became authoritative idle state")
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	state, err := h.agentBusyState(context.Background(), 7000, 2000)
	if err != nil || state.Get("busy") != false {
		t.Fatal(state, err)
	}
}

func TestThinkingBusyRetainsMissingKnownFileUntilRecovery(t *testing.T) {
	h, _, _ := nativeManualFixture(t, `await finish({ok:true})`)
	seedThinkingChat(t, h, "user-1", "foreground", j.New(), 4000)
	if _, err := h.agentBusyState(t.Context(), 5000, 2000); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(h.root, "users", "user-1", "chats", "foreground.md")
	if err := os.Rename(path, path+".unavailable"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := h.agentBusyState(t.Context(), 7000, 2000); err == nil {
			t.Fatal("Missing observed conversation became authoritative idle")
		}
	}
	if err := os.Rename(path+".unavailable", path); err != nil {
		t.Fatal(err)
	}
	state, err := h.agentBusyState(t.Context(), 7000, 2000)
	if err != nil || state.Get("busy") != false {
		t.Fatal(state, err)
	}
}

func TestThinkingUsesActiveProfilesAndRetainsUnavailableHistoryScopes(t *testing.T) {
	h, _, _ := nativeManualFixture(t, `await finish({ok:true})`)
	seedThinkingChat(t, h, "user-1", "current", j.New(), 1000)
	seedThinkingChat(t, h, "former", "historical", j.New(), 4000)
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	users, err := h.thinkingUsers(t.Context())
	if err != nil || len(users) != 1 || users[0] != "user-1" {
		t.Fatal("Removed profiles remained eligible for new background launches", users, err)
	}
	if _, err := h.agentBusyState(t.Context(), 5000, 2000); err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(h.root, "users", "former")
	if err := os.Rename(directory, directory+"-unavailable"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.agentBusyState(t.Context(), 7000, 2000); err == nil {
		t.Fatal("Unavailable known profile history became authoritative idle")
	}
	if err := os.Rename(directory+"-unavailable", directory); err != nil {
		t.Fatal(err)
	}
}

func TestThinkingAutonomyPromptsKeepLocalTimeTopicAndRestScope(t *testing.T) {
	location, err := time.LoadLocation("Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	for _, topic := range []string{"", "garden.md"} {
		t.Run(topic, func(t *testing.T) {
			h, _ := nativeAutomationFixture(t)
			now := float64(1700000000000)
			ctx := WithConversationTime(t.Context(), time.UnixMilli(int64(now)).In(location))
			scope := j.New("kind", "generic", "userId", "clara")
			label := "your own generic autonomy"
			if topic != "" {
				scope.Set("topic", topic)
				label = "your subconscious topic: " + topic
			}
			if _, err := h.thinkingQuery(ctx, "clara", "schedule", j.New("command", "ensure", "scope", scope, "directory", filepath.Join(h.root, "users", "clara"), "intervalMs", float64(600000), "now", now)); err != nil {
				t.Fatal(err)
			}
			settings := j.New("autonomy", j.New("generic", j.New("intervalMs", float64(600000))))
			prompt, relevant, err := h.autonomyPrompt(ctx, scope, settings, now)
			if err != nil || !relevant {
				t.Fatal("Autonomy scope lost its usable prompt", prompt, relevant, err)
			}
			for _, required := range []string{"2023-11-15 00:13:20 (Wednesday)", label, "Minimum interval after this cycle: 10 minutes", "autonomy_rest", "whole cycle and its tool work finish"} {
				if !strings.Contains(prompt, required) {
					t.Fatalf("Missing autonomy context %q in %s", required, prompt)
				}
			}
		})
	}
}

func TestThinkingNativePlaybookAdmissionPreservesIdleWaiterContracts(t *testing.T) {
	for _, scenario := range []string{"concurrent", "quiet-period", "cancelled"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, _ := nativeAutomationFixture(t)
				a := &playbookActions{p: &playbookPump{x: &executionRuntime{handler: h}, user: "user-1"}, request: j.New(), scope: j.New("profile", "playbooks")}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				acquired := make(chan func(), 2)
				failed := make(chan error, 2)
				launch := func(id string) {
					control := playbooks.NewExecutionControl(ctx, 1)
					control.Start()
					go func() {
						defer control.Clear()
						release, err := a.admit(control, j.New(), j.New("id", id), func(*j.Object) error { return nil })
						if err != nil {
							failed <- err
						} else {
							acquired <- release
						}
					}()
				}
				if scenario == "quiet-period" {
					seedThinkingChat(t, h, "user-1", "recent", j.New(), float64(time.Now().UnixMilli()))
					launch("quiet")
					synctest.Wait()
					time.Sleep(9 * time.Minute)
					synctest.Wait()
					if len(acquired) != 0 || len(failed) != 0 {
						t.Fatal("Quiet wait admitted early or spent the execution timeout")
					}
					time.Sleep(time.Minute + time.Millisecond)
					synctest.Wait()
				} else {
					finish := h.beginAgentWork("chat", "foreground")
					launch("first")
					if scenario == "concurrent" {
						launch("second")
					}
					synctest.Wait()
					if len(acquired) != 0 {
						t.Fatal("Foreground work did not hold native admission")
					}
					if scenario == "cancelled" {
						cancel()
						synctest.Wait()
						finish()
						if err := <-failed; err != context.Canceled || len(acquired) != 0 || len(h.nativeAgentWork()) != 0 {
							t.Fatal("Cancelled waiter acquired or leaked work", err)
						}
						return
					}
					finish()
					time.Sleep(time.Second)
					synctest.Wait()
				}
				if len(acquired) != 1 || len(failed) != 0 {
					t.Fatal("Idle boundary did not admit exactly one waiter", len(acquired), len(failed))
				}
				release := <-acquired
				release()
				release()
				if scenario == "concurrent" {
					time.Sleep(time.Second)
					synctest.Wait()
					if len(acquired) != 1 || len(failed) != 0 {
						t.Fatal("Remaining waiter did not acquire the released owner")
					}
					(<-acquired)()
				}
				if len(h.nativeAgentWork()) != 0 {
					t.Fatal("Released admission left stale work")
				}
			})
		})
	}
}
