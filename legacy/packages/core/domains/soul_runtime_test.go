package domains

import (
	"context"
	"errors"
	"fmt"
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
	identity "github.com/aristath/go-identity"
	j "github.com/aristath/go-storage/jsonvalue"
)

func soulFixture(t *testing.T, complete func(*j.Object) string) (*Handler, *ExecutionProvider) {
	t.Helper()
	h, provider := nativeAutomationFixture(t)
	server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/models" {
			jsonResponse(w, 200, []any{j.New("id", "soul-model", "context", float64(200000))})
			return
		}
		if r.URL.Path == "/api/aliases" {
			jsonResponse(w, 200, []any{})
			return
		}
		q, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		text := complete(q)
		if q.Get("stream") == true {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("content", text), "finish_reason", "stop")})))
		} else {
			jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", text), "finish_reason", "stop")}))
		}
	})))
	t.Cleanup(server.Close)
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
	if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", server.URL+"/v1", "defaultModel", "soul-model", "contextSize", float64(200000), "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
		t.Fatal(reply)
	}
	return h, provider
}

func seedSoul(t *testing.T, h *Handler, user string, count int) *j.Object {
	t.Helper()
	seedThinkingChat(t, h, user, "reactions", j.New(), 1000)
	fields := h.thinkingFields(user).Merge(j.New("sessionId", "reactions"))
	chat, err := h.contextDocument(fields)
	if err != nil {
		t.Fatal(err)
	}
	messages := []any{}
	for id := 1; id <= count; id++ {
		messages = append(messages, j.New("id", float64(id), "session_id", "reactions", "role", "assistant", "created_at", 1000, "finalized_at", 1000, "state", "final", "content", conversations.NormalizeContent(fmt.Sprintf("%s original α🐾 %d", user, id)), "reaction", "heart", "reaction_created_at", 1000))
	}
	chat.Set("messages", messages)
	if _, err := conversations.Write(stringValue(fields.Get("directory")), chat, false, "", ""); err != nil {
		t.Fatal(err)
	}
	definition := j.New("modules", j.New("SOUL-CORE.md", "Front original", "SOUL-UNUSED.md", "Unused front", "SOUL-CORE-SUBCONSCIOUS.md", "Private original", "SOUL-UNUSED-SUBCONSCIOUS.md", "Unused private"), "compositions", j.New("chat", []any{"SOUL-CORE.md"}, "subconscious", []any{"SOUL-CORE-SUBCONSCIOUS.md"}, "autonomy", []any{"SOUL-CORE-SUBCONSCIOUS.md"}))
	var typed identity.Definition
	if err := decode(definition, &typed); err != nil {
		t.Fatal(err)
	}
	q := h.identityRequest(user)
	q.Op, q.Action, q.Target, q.Definition = "mutate", "save-definition", "soul", &typed
	q.Expected = 0
	if reply := h.identity.Mutate(q, []identity.Request{q}, nil); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	q.Op = "read"
	read, err := identityRead(q)
	if err != nil {
		t.Fatal(err)
	}
	return objectValue(read)
}

func soulPromptInput(q *j.Object) string {
	messages := values(q.Get("messages"))
	if len(messages) == 0 {
		return ""
	}
	return stringValue(objectValue(messages[len(messages)-1]).Get("content"))
}

func soulProcessed(t *testing.T, h *Handler, user string) int {
	t.Helper()
	chat, err := h.contextDocument(h.thinkingFields(user).Merge(j.New("sessionId", "reactions")))
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, raw := range values(chat.Get("messages")) {
		if objectValue(raw).Get("reaction_processed") == true {
			count++
		}
	}
	return count
}

func TestSoulPipelineTerminalBranchesAndRetainedResults(t *testing.T) {
	for _, scenario := range []string{"below-threshold", "no-change", "magi-rejected", "not-approved", "malformed", "updated", "identity-changed"} {
		t.Run(scenario, func(t *testing.T) {
			var calls, drafts atomic.Int32
			var h *Handler
			var edit sync.Once
			h, _ = soulFixture(t, func(q *j.Object) string {
				calls.Add(1)
				prompt := soulPromptInput(q)
				if len(values(q.Get("messages"))) > 1 {
					if scenario == "magi-rejected" || scenario == "not-approved" && (strings.Contains(prompt, "You are reviewing a proposed revision") || strings.Contains(prompt, "VOTE: reject")) {
						return "VOTE: reject\nREASONING: Preserve identity\nCONSENSUS: reject\nTALLY: 0/3"
					}
					if scenario == "identity-changed" {
						edit.Do(func() {
							current := h.identityRequest("user-1")
							current.Op, current.Target = "read", "soul"
							before, err := identityRead(current)
							if err != nil {
								t.Error(err)
								return
							}
							current.Expected = objectValue(before).Get("version")
							var definition identity.Definition
							if err := decode(objectValue(before).Get("soulDefinition"), &definition); err != nil {
								t.Error(err)
								return
							}
							definition.Modules["SOUL-CORE.md"] = "Concurrent identity"
							current.Op, current.Action, current.Target, current.Definition = "mutate", "save-definition", "soul", &definition
							if reply := h.identity.Mutate(current, []identity.Request{current}, nil); reply.Error != "" {
								t.Error(reply.Error)
							}
						})
					}
					return "VOTE: approve\nREASONING: Supported\nCONSENSUS: approve\nTALLY: 3/3"
				}
				if strings.HasPrefix(prompt, "You are reviewing a set of user reactions") {
					return "Keep the useful pattern"
				}
				if strings.HasPrefix(prompt, "You have summarized patterns") {
					if scenario == "no-change" {
						return "NO_CHANGE_WARRANTED: Already useful"
					}
					return "CHANGE_WARRANTED: Clarify the existing voice"
				}
				if strings.HasPrefix(prompt, "Produce a complete revised SOUL") {
					iteration := drafts.Add(1)
					if iteration > 1 && scenario == "not-approved" && !strings.Contains(prompt, "TALLY: 0/3") {
						t.Error("Later draft lost reviewed feedback")
					}
					if iteration > 1 && scenario == "malformed" && !strings.Contains(prompt, "The draft could not be reviewed:") {
						t.Error("Later draft lost validation feedback")
					}
					if scenario == "malformed" {
						return `{"modules":{}}`
					}
					return `{"modules":{"SOUL-CORE.md":"Front revised","SOUL-UNUSED.md":"Unused front"},"compositions":{"chat":["SOUL-CORE.md"]}}`
				}
				return "Unexpected request"
			})
			count := 100
			if scenario == "below-threshold" {
				count = 99
			}
			original := seedSoul(t, h, "user-1", count)
			frame := newSoulFrame("user-1", "soul-test:"+scenario, "manual", time.Now())
			frame.Set("workspace", filepath.Join(h.root, "users", stringValue(frame.Get("user"))))
			if scenario == "not-approved" {
				// Retained controlled reviews isolate the five-draft limit from
				// the real independent-reviewer execution covered by other cases.
				steps := objectValue(frame.Get("steps"))
				steps.Set("brief", j.New("magi", true, "text", "CONSENSUS: approve"))
				for i := 1; i <= 5; i++ {
					steps.Set(fmt.Sprintf("review-%d", i), j.New("magi", true, "text", "TALLY: 0/3"))
				}
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if err := h.runSoul(ctx, frame); err != nil {
				t.Fatal(err)
			}
			outcome := objectValue(frame.Get("outcome"))
			result := objectValue(outcome.Get("result"))
			expected := scenario
			if scenario == "malformed" {
				expected = "not-approved"
			}
			if outcome.Has("error") || result.Get("status") != expected || frame.Get("ready") != true {
				t.Fatal("Terminal capability changed", string(j.Encode(outcome)))
			}
			processed := 100
			if scenario == "below-threshold" || scenario == "identity-changed" {
				processed = 0
			}
			if actual := soulProcessed(t, h, "user-1"); actual != processed {
				t.Fatal("Wrong reaction cohort acknowledged", actual, result)
			}
			if scenario == "below-threshold" && calls.Load() != 0 {
				t.Fatal("Below-threshold invoked a model")
			}
			if scenario == "malformed" && drafts.Load() != 5 {
				t.Fatal("Draft retry limit changed", drafts.Load())
			}
			if scenario == "not-approved" && (drafts.Load() != 5 || contextNumber(result.Get("iterations")) != 5) {
				t.Fatal("Rejected valid drafts did not exhaust the five attempts", drafts.Load(), result)
			}
			before := calls.Load()
			if err := h.runSoul(ctx, frame); err != nil || calls.Load() != before {
				t.Fatal("Terminal recovery repeated model work", err)
			}
			if scenario == "updated" {
				q := h.identityRequest("user-1")
				q.Op, q.Target = "read", "soul"
				value, err := identityRead(q)
				definition := objectValue(objectValue(value).Get("soulDefinition"))
				if err != nil || objectValue(value).Get("version") == original.Get("version") || objectValue(definition.Get("modules")).Get("SOUL-CORE-SUBCONSCIOUS.md") != "Private original" || objectValue(definition.Get("modules")).Get("SOUL-CORE.md") != "Front revised" {
					t.Fatal("Publication lost complete voice identity", value, err)
				}
			}
		})
	}
}

func TestSoulRetainsAcceptedCompletionAcrossReplacementAndLostCheckpoint(t *testing.T) {
	var calls atomic.Int32
	h, provider := soulFixture(t, func(q *j.Object) string {
		calls.Add(1)
		if strings.HasPrefix(soulPromptInput(q), "You have summarized") {
			return "NO_CHANGE_WARRANTED: Preserve original"
		}
		return "Original summary α🐾"
	})
	seedSoul(t, h, "user-1", 100)
	frame := newSoulFrame("user-1", "soul-recovery", "manual", time.Now())
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	original := h.effect
	var failed atomic.Bool
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && pending.Get("callId") == "soul-recovery" && objectValue(objectValue(pending.Get("steps")).Get("summarize")).Has("text") && !failed.Swap(true) {
			return nil, errors.New("Lost local checkpoint")
		}
		return original(ctx, action, user, args)
	}
	if err := h.runSoul(ctx, frame); err == nil || calls.Load() != 1 {
		t.Fatal("Fault missed accepted completion", err, calls.Load())
	}
	h.Close()
	replacement := New(h.root, h.appRoot, "user-1", provider.Call)
	t.Cleanup(replacement.Close)
	frames, err := replacement.soulFrames(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var retained *j.Object
	for _, v := range frames {
		if objectValue(v).Get("callId") == "soul-recovery" {
			retained = objectValue(v)
		}
	}
	if retained == nil {
		t.Fatal("Lost accepted pipeline")
	}
	if err := replacement.runSoul(ctx, retained); err != nil || calls.Load() != 2 || soulProcessed(t, replacement, "user-1") != 100 {
		t.Fatal("Replacement repeated accepted inference or lost publication", err, calls.Load())
	}
}

func TestSoulScheduleLocalBoundariesAndDisabledAdmission(t *testing.T) {
	location, err := time.LoadLocation("Europe/Athens")
	if err != nil {
		t.Fatal(err)
	}
	for _, date := range []string{"2026-02-10T02:59:59", "2026-02-10T03:00:00", "2026-10-25T04:00:00", "2026-03-28T20:00:00"} {
		now, err := time.ParseInLocation("2006-01-02T15:04:05", date, location)
		if err != nil {
			t.Fatal(err)
		}
		next := nextSoulRun(now)
		if !next.After(now) || next.Sub(now) > 25*time.Hour {
			t.Fatal("Invalid next local run", now, next)
		}
	}
	for _, pair := range [][2]string{
		{"2026-03-29T00:00:00+02:00", "2026-03-29T04:00:00+03:00"},
		{"2026-03-29T04:00:00+03:00", "2026-03-30T04:00:00+03:00"},
		{"2026-03-30T04:00:00+03:00", "2026-03-31T03:00:00+03:00"},
		{"2026-10-25T00:00:00+03:00", "2026-10-25T03:00:00+03:00"},
		{"2026-10-25T03:30:00+03:00", "2026-10-26T03:00:00+02:00"},
	} {
		now, err := time.Parse(time.RFC3339, pair[0])
		if err != nil {
			t.Fatal(err)
		}
		next := nextSoulRun(now.In(location))
		if next.Format(time.RFC3339) != pair[1] {
			t.Fatal("Local trigger changed at a timezone boundary", pair, next)
		}
	}
	h, _ := soulFixture(t, func(*j.Object) string { t.Error("Disabled schedule ran inference"); return "" })
	thinkingDevice(t, h, j.New("soulUpdate", j.New("enabled", false)))
	now := time.Date(2026, 2, 10, 2, 0, 0, 0, location)
	s := &soulRuntime{ctx: t.Context(), active: map[string]*soulRun{}}
	if err := h.soulTick(s, now); err != nil {
		t.Fatal(err)
	}
	if err := h.soulTick(s, now.Add(2*time.Hour)); err != nil {
		t.Fatal(err)
	}
	frames, err := h.soulFrames(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range frames {
		f := objectValue(v)
		if f.Get("domain") == "soul-runtime" || f.Get("batch") != nil {
			t.Fatal("Disabled scheduling admitted work", f)
		}
	}
}

func TestSoulReactionSnapshotsKeepNewerChangesAndUnavailableRoots(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	seedSoul(t, h, "user-1", 100)
	review, err := h.soulReaction(t.Context(), "user-1", "prepare", j.New())
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(h.root, "users/user-1/chats")
	chat, err := h.contextDocument(h.thinkingFields("user-1").Merge(j.New("sessionId", "reactions")))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(values(chat.Get("messages"))[0]).Set("reaction_created_at", 999000)
	if _, err := conversations.Write(directory, chat, false, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := h.soulReaction(t.Context(), "user-1", "ack", j.New("guard", review.Get("guard"), "observed", objectValue(review.Get("value")).Get("observed"))); err != nil {
		t.Fatal(err)
	}
	if count := soulProcessed(t, h, "user-1"); count != 99 {
		t.Fatal("ACK consumed changed reaction", count)
	}
	if err := os.Rename(directory, directory+"-offline"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.soulReaction(t.Context(), "user-1", "prepare", j.New()); err == nil {
		t.Fatal("Unavailable root became empty")
	}
	if _, err := os.Stat(directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("Unavailable storage was recreated", err)
	}
	if err := os.Rename(directory+"-offline", directory); err != nil {
		t.Fatal(err)
	}
}

func soulApprovedResponse(q *j.Object, private bool) string {
	prompt := soulPromptInput(q)
	if len(values(q.Get("messages"))) > 1 {
		return "VOTE: approve\nREASONING: Supported\nCONSENSUS: approve\nTALLY: 3/3"
	}
	if strings.HasPrefix(prompt, "You are reviewing a set of user reactions") {
		return "Original summary"
	}
	if strings.HasPrefix(prompt, "You have summarized patterns") {
		return "CHANGE_WARRANTED: Clarify the existing voice"
	}
	if private {
		return `{"modules":{"SOUL-CORE.md":"Private revised","SOUL-UNUSED.md":"Unused private"},"compositions":{"subconscious":["SOUL-CORE.md"],"autonomy":["SOUL-CORE.md"]}}`
	}
	return `{"modules":{"SOUL-CORE.md":"Front revised","SOUL-UNUSED.md":"Unused front"},"compositions":{"chat":["SOUL-CORE.md"]}}`
}

func TestSoulPrivateVoicePreservesForegroundAndAllCompositions(t *testing.T) {
	h, _ := soulFixture(t, func(q *j.Object) string {
		prompt := soulPromptInput(q)
		if strings.Contains(prompt, "Front original") || strings.Contains(prompt, "Unused front") {
			t.Error("Another voice entered the private review")
		}
		return soulApprovedResponse(q, true)
	})
	original := seedSoul(t, h, "clara", 100)
	frame := newSoulFrame("clara", "private-update", "manual", time.Now())
	frame.Set("workspace", filepath.Join(h.root, "users", stringValue(frame.Get("user"))))
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if err := h.runSoul(ctx, frame); err != nil {
		t.Fatal(err)
	}
	if result := objectValue(objectValue(frame.Get("outcome")).Get("result")); result.Get("status") != "updated" {
		t.Fatal("Private review failed", frame.Get("outcome"))
	}
	q := h.identityRequest("clara")
	q.Op, q.Target = "read", "soul"
	read, err := identityRead(q)
	definition := objectValue(objectValue(read).Get("soulDefinition"))
	modules := objectValue(definition.Get("modules"))
	if err != nil || modules.Get("SOUL-CORE.md") != "Front original" || modules.Get("SOUL-CORE-SUBCONSCIOUS.md") != "Private revised" || modules.Get("SOUL-UNUSED-SUBCONSCIOUS.md") != "Unused private" || !j.DeepEqual(definition.Get("compositions"), objectValue(original.Get("soulDefinition")).Get("compositions")) {
		t.Fatal("Private publication lost complete identity", read, err)
	}
}

func TestSoulPublicationAndAcknowledgementRecoverWithoutDuplicateRevisions(t *testing.T) {
	for _, boundary := range []string{"prepared", "published", "acknowledged"} {
		t.Run(boundary, func(t *testing.T) {
			var calls atomic.Int32
			h, provider := soulFixture(t, func(q *j.Object) string { calls.Add(1); return soulApprovedResponse(q, false) })
			seedSoul(t, h, "user-1", 100)
			frame := newSoulFrame("user-1", "publication-recovery", "manual", time.Now())
			frame.Set("workspace", filepath.Join(h.root, "users", stringValue(frame.Get("user"))))
			var failed atomic.Bool
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				f := objectValue(objectValue(args).Get("pending"))
				matched := boundary == "prepared" && objectValue(f.Get("publication")).Get("op") == "publish" || boundary == "published" && f.Get("published") != nil || boundary == "acknowledged" && f.Get("outcome") != nil
				if action == "domainObservations" && f.Get("callId") == "publication-recovery" && matched && !failed.Swap(true) {
					return nil, errors.New("Publication checkpoint unavailable")
				}
				return original(ctx, action, user, args)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if err := h.runSoul(ctx, frame); err == nil || !failed.Load() {
				t.Fatal("Publication fault did not intercept the boundary", err, frame.Get("outcome"))
			}
			before := calls.Load()
			h.Close()
			replacement := New(h.root, h.appRoot, "user-1", provider.Call)
			t.Cleanup(replacement.Close)
			frames, err := replacement.soulFrames(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var saved *j.Object
			for _, raw := range frames {
				if objectValue(raw).Get("callId") == "publication-recovery" {
					saved = objectValue(raw)
				}
			}
			if saved == nil {
				t.Fatal("Prepared publication was lost")
			}
			if err := replacement.runSoul(ctx, saved); err != nil {
				t.Fatal(err)
			}
			q := replacement.identityRequest("user-1")
			q.Op, q.Target = "read", "soul"
			read, err := identityRead(q)
			if err != nil || objectValue(read).Get("version") != float64(2) || calls.Load() != before || soulProcessed(t, replacement, "user-1") != 100 || objectValue(saved.Get("outcome")).Has("error") {
				t.Fatal("Recovery repeated an effect, revision or lost reaction ACK", read, err, calls.Load(), before, saved.Get("outcome"))
			}
		})
	}
}

func TestSoulSchedulerContinuesHealthyProfilesAndDeduplicatesDiscovery(t *testing.T) {
	h, _ := soulFixture(t, func(q *j.Object) string {
		if strings.HasPrefix(soulPromptInput(q), "You have summarized") {
			return "NO_CHANGE_WARRANTED: Existing identity"
		}
		return "Original summary"
	})
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"broken", "user-1", "user-1"}, nil })
	seedSoul(t, h, "broken", 100)
	seedSoul(t, h, "user-1", 100)
	path := filepath.Join(h.root, "users/broken/chats/reactions.md")
	if err := os.WriteFile(path, []byte("Damaged original history"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancelCause(t.Context())
	s := &soulRuntime{ctx: ctx, active: map[string]*soulRun{}}
	t.Cleanup(func() { cancel(conversations.ErrJobDetached); s.workers.Wait() })
	now := time.Now()
	if err := h.soulTick(s, now); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.next = now
	s.mu.Unlock()
	for range 2 {
		if err := h.soulTick(s, now); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		frames, err := h.soulFrames(ctx)
		if err != nil {
			t.Fatal(err)
		}
		ready, count := false, 0
		for _, raw := range frames {
			f := objectValue(raw)
			if f.Get("domain") == "soul-runtime" && f.Get("user") == "user-1" {
				count++
				ready = f.Get("ready") == true
			}
		}
		if ready {
			if count != 1 || soulProcessed(t, h, "user-1") != 100 {
				t.Fatal("Healthy profile duplicated or lost its review", count)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Damaged profile blocked healthy work")
		}
		time.Sleep(time.Millisecond)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "Damaged original history" {
		t.Fatal("Recovery changed damaged bytes", err)
	}
}

func TestSoulPromptSubstitutionAndMissingKeys(t *testing.T) {
	app := t.TempDir()
	if err := os.MkdirAll(filepath.Join(app, "data/soul"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/soul/fixture.md"), []byte("{{text}} {{text}} {{rows}} {{missing}}"), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	got, err := h.soulPrompt("fixture.md", j.New("text", "α😀", "rows", []any{1, true}))
	if err != nil || got != "α😀 α😀 [1,true] {{missing}}" {
		t.Fatal("Prompt values changed", got, err)
	}
}

func TestSoulCancellationRetainsReactionsAndStopsOnlyItsAcceptedRequest(t *testing.T) {
	h, provider := soulFixture(t, func(*j.Object) string { t.Error("Controlled cancellation used HTTP inference"); return "" })
	seedSoul(t, h, "user-1", 100)
	accepted := make(chan struct{})
	var requests atomic.Int32
	original := provider.calls.execute
	provider.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		if objectValue(input.Get("effect")).Get("kind") != "automation-completion" {
			return original(ctx, input, call)
		}
		requests.Add(1)
		close(accepted)
		<-ctx.Done()
		return physicalFailure(context.Cause(ctx))
	}
	ctx, cancel := context.WithCancel(t.Context())
	frame := newSoulFrame("user-1", "cancelled-soul", "manual", time.Now())
	finished := make(chan error, 1)
	go func() { finished <- h.runSoul(ctx, frame) }()
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("Model request was not accepted")
	}
	cancel()
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Cancellation stranded the accepted effect")
	}
	if !objectValue(frame.Get("outcome")).Has("error") || frame.Get("ready") != true || requests.Load() != 1 || soulProcessed(t, h, "user-1") != 0 {
		t.Fatal("Cancellation lost reactions or repeated accepted work", frame.Get("outcome"), requests.Load())
	}
}

func TestSoulManualMarkUsesOriginalOwnerAndReturnsTheRetainedResult(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	seedSoul(t, h, "user-1", 1)
	seedSoul(t, h, "user-2", 1)
	h.StartSoul()
	h.StartSoul()
	rows := values(h.soulCall(t.Context(), j.New("user", "user-1", "command", "list")).Get("result"))
	if len(rows) != 1 {
		t.Fatal("Manual list lost owning profile", rows)
	}
	foreign := objectValue(j.Clone(rows[0]))
	foreign.Set("user_id", "user-2")
	q := j.New("user", "user-1", "command", "mark", "callId", "original-mark", "rows", append(rows, foreign))
	if reply := h.soulCall(t.Context(), q); reply.Has("error") {
		t.Fatal(reply)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		reply := h.soulCall(t.Context(), q.Copy().Merge(j.New("command", "status")))
		if reply.Get("ready") == true {
			result := objectValue(objectValue(reply.Get("result")).Get("result"))
			if contextNumber(result.Get("updated")) != 1 || soulProcessed(t, h, "user-1") != 1 || soulProcessed(t, h, "user-2") != 0 {
				t.Fatal("Manual ACK crossed profiles", reply)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Manual acknowledgement did not settle", reply)
		}
		time.Sleep(time.Millisecond)
	}
	if replay := h.soulCall(t.Context(), q); replay.Get("ready") != true {
		t.Fatal("Lost terminal reply repeated manual selection", replay)
	}
	inspection := string(j.Encode(h.soulCall(t.Context(), j.New("user", "user-1", "command", "inspect"))))
	if strings.Contains(inspection, "user-1 original") || strings.Contains(inspection, "user-2") || strings.Contains(inspection, "Front original") || strings.Contains(inspection, "llmApiKey") {
		t.Fatal("Inspection exposed another profile or review content")
	}
	if ack := h.soulCall(t.Context(), q.Copy().Merge(j.New("command", "ack"))); ack.Has("error") {
		t.Fatal(ack)
	}
	h.stopSoul(false)
	if reply := h.soulCall(t.Context(), q.Copy().Merge(j.New("callId", "while-stopped"))); !reply.Has("error") {
		t.Fatal("Stopped runtime admitted a new mutation")
	}
}

func TestSoulReadBackMismatchPreservesReactionsAndAConcurrentRevision(t *testing.T) {
	h, _ := nativeAutomationFixture(t)
	seedSoul(t, h, "user-1", 100)
	frame := newSoulFrame("user-1", "verified-publication", "manual", time.Now())
	steps := objectValue(frame.Get("steps"))
	for key, text := range map[string]string{"summarize": "Original summary", "judge": "CHANGE_WARRANTED: Clarify", "brief": "CONSENSUS: approve", "draft-1": soulApprovedResponse(j.New(), false), "review-1": "TALLY: 3/3"} {
		steps.Set(key, j.New("text", text, "magi", key == "brief" || key == "review-1"))
	}
	// Already returned controlled model outcomes require configured device
	// selection, but never execute a model during this publication check.
	thinkingDevice(t, h, j.New("defaultModel", "controlled"))
	var changed atomic.Bool
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		f := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && f.Get("callId") == "verified-publication" && f.Get("published") != nil && !changed.Swap(true) {
			q := h.identityRequest("user-1")
			q.Op, q.Target = "read", "soul"
			read, err := identityRead(q)
			if err != nil {
				return nil, err
			}
			var definition identity.Definition
			if err := decode(objectValue(read).Get("soulDefinition"), &definition); err != nil {
				return nil, err
			}
			definition.Modules["SOUL-CORE.md"] = "Concurrent new revision"
			q.Op, q.Action, q.Expected, q.Definition = "mutate", "save-definition", objectValue(read).Get("version"), &definition
			if reply := h.identity.Mutate(q, []identity.Request{q}, nil); reply.Error != "" {
				return nil, errors.New(reply.Error)
			}
		}
		return original(ctx, action, user, args)
	}
	if err := h.runSoul(t.Context(), frame); err != nil {
		t.Fatal(err)
	}
	if errorText := stringValue(objectValue(frame.Get("outcome")).Get("error")); errorText != "SOUL update write verification failed" || soulProcessed(t, h, "user-1") != 0 {
		t.Fatal("Failed verification acknowledged reactions", errorText)
	}
	q := h.identityRequest("user-1")
	q.Op, q.Target = "read", "soul"
	read, err := identityRead(q)
	if err != nil || objectValue(read).Get("content") != "Concurrent new revision" {
		t.Fatal("Verification repaired over a newer edit", read, err)
	}
}

func TestSoulOverlappingManualTriggersAndQueuedCancellationUseOneInvocation(t *testing.T) {
	h, provider := soulFixture(t, func(*j.Object) string { t.Error("Controlled provider used HTTP"); return "" })
	seedSoul(t, h, "user-1", 100)
	accepted := make(chan context.Context, 1)
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var calls atomic.Int32
	original := provider.calls.execute
	provider.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		if objectValue(input.Get("effect")).Get("kind") != "automation-completion" {
			return original(ctx, input, call)
		}
		text := "NO_CHANGE_WARRANTED: Preserve identity"
		if calls.Add(1) == 1 {
			accepted <- ctx
			select {
			case <-release:
			case <-ctx.Done():
				return physicalFailure(ctx.Err())
			}
			text = "Original summary"
		}
		return j.New("value", j.New("completion", j.New("choices", []any{j.New("message", j.New("content", text))})))
	}
	h.StartSoul()
	q := j.New("command", "start", "user", "user-1", "callId", "first")
	for range 2 {
		if reply := h.soulCall(t.Context(), q); reply.Has("error") {
			t.Fatal(reply)
		}
	}
	var physical context.Context
	select {
	case physical = <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("Original request was not admitted")
	}
	second := q.Copy().Merge(j.New("callId", "second"))
	if reply := h.soulCall(t.Context(), second); reply.Has("error") {
		t.Fatal(reply)
	}
	if reply := h.soulCall(t.Context(), second.Copy().Merge(j.New("command", "cancel"))); reply.Has("error") {
		t.Fatal(reply)
	}
	if physical.Err() != nil || calls.Load() != 1 {
		t.Fatal("Queued cancellation cancelled or repeated another invocation", calls.Load(), physical.Err())
	}
	unblock()
	deadline := time.Now().Add(5 * time.Second)
	for {
		firstResult := h.soulCall(t.Context(), q.Copy().Merge(j.New("command", "status")))
		secondResult := h.soulCall(t.Context(), second.Copy().Merge(j.New("command", "status")))
		if firstResult.Get("ready") == true && secondResult.Get("ready") == true {
			if objectValue(firstResult.Get("result")).Has("error") || !objectValue(secondResult.Get("result")).Has("error") || calls.Load() != 2 || soulProcessed(t, h, "user-1") != 100 {
				t.Fatal("Concurrent admission lost original results", firstResult, secondResult, calls.Load())
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Queued cancellation stranded an accepted invocation", firstResult, secondResult)
		}
		time.Sleep(time.Millisecond)
	}
	h.stopSoul(false)
}

func TestSoulRestartRearmsUnadmittedTriggerAndEmptyCompletionDoesNotConsumeReactions(t *testing.T) {
	var calls atomic.Int32
	h, _ := soulFixture(t, func(*j.Object) string { calls.Add(1); return "" })
	seedSoul(t, h, "user-1", 100)
	now := time.Now()
	s := &soulRuntime{ctx: t.Context(), active: map[string]*soulRun{}}
	if err := h.soulTick(s, now); err != nil {
		t.Fatal(err)
	}
	frames, err := h.soulFrames(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) != 0 || !s.next.After(now) {
		t.Fatal("Idle restart retained an operation or ran a missed trigger", frames, s.next)
	}
	frame := newSoulFrame("user-1", "empty-completion", "manual", now)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := h.runSoul(ctx, frame); err != nil {
		t.Fatal(err)
	}
	if text := stringValue(objectValue(frame.Get("outcome")).Get("error")); text != "Soul update LLM step produced no output" || calls.Load() != 1 || soulProcessed(t, h, "user-1") != 0 {
		t.Fatal("Empty infrastructure result consumed reactions", text, calls.Load())
	}
}

func TestSoulDoesNotReplayAnUnreturnedCompletionOnAReplacementProvider(t *testing.T) {
	h, provider := soulFixture(t, func(*j.Object) string { t.Error("Controlled lifetime used HTTP"); return "" })
	var selected atomic.Pointer[ExecutionProvider]
	selected.Store(provider)
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		return selected.Load().Call(ctx, action, user, args)
	}
	seedSoul(t, h, "user-1", 100)
	accepted, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var calls atomic.Int32
	original := provider.calls.execute
	provider.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		if objectValue(input.Get("effect")).Get("kind") != "automation-completion" {
			return original(ctx, input, call)
		}
		calls.Add(1)
		close(accepted)
		<-release
		return j.New("value", j.New("completion", j.New("choices", []any{j.New("message", j.New("content", "Retained original summary"))})))
	}
	frame := newSoulFrame("user-1", "original-provider", "manual", time.Now())
	frame.Set("settings", objectValue(h.setting("user-1", "load-device", nil).Get("result")))
	ctx, detach := context.WithCancelCause(t.Context())
	finished := make(chan error, 1)
	go func() {
		_, err := h.soulStep(ctx, frame, "summarize", "summarize.md", j.New("reactions", []any{}), false)
		finished <- err
	}()
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("Completion was not accepted")
	}
	detach(conversations.ErrJobDetached)
	if err := <-finished; !errors.Is(err, conversations.ErrJobDetached) {
		t.Fatal("Detachment did not retain physical work", err)
	}
	replacement := NewExecutionProvider(h.root, nil)
	t.Cleanup(func() { replacement.Close(context.Background()) })
	selected.Store(replacement)
	_, err := h.soulStep(t.Context(), frame, "summarize", "summarize.md", j.New(), false)
	var unknown *conversations.JobOutcomeUnknown
	if !errors.As(err, &unknown) || calls.Load() != 1 || len(replacement.calls.inventory("user-1")) != 0 {
		t.Fatal("Replacement replayed uncertain inference", err, calls.Load())
	}
	unblock()
	selected.Store(provider)
	id := "job:" + h.root + ":original-provider:summarize:tool-effect"
	returned := waitNativePhysicalReceipt(t, provider, id)
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", id, "receipt", returned.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}

func TestSoulCoreDetachDoesNotWaitForAnExpiredModelObserverDuringProviderOutage(t *testing.T) {
	h, provider := soulFixture(t, func(*j.Object) string { t.Error("Controlled outage used HTTP"); return "" })
	seedSoul(t, h, "user-1", 100)
	var outage atomic.Bool
	originalEffect := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "jobProvider" && outage.Load() {
			return nil, errors.New("Controlled physical observation outage")
		}
		return originalEffect(ctx, action, user, args)
	}
	accepted := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	original := provider.calls.execute
	provider.calls.execute = func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		if objectValue(input.Get("effect")).Get("kind") != "automation-completion" {
			return original(ctx, input, call)
		}
		close(accepted)
		<-release
		return j.New("value", j.New("completion", j.New("choices", []any{j.New("message", j.New("content", "Accepted original summary"))})))
	}
	h.StartSoul()
	h.soulMu.Lock()
	s := h.soul
	h.soulMu.Unlock()
	frame := newSoulFrame("user-1", "expired-observer", "manual", time.Now().Add(-time.Hour+500*time.Millisecond))
	h.launchSoul(s, frame)
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("Original model was not accepted")
	}
	outage.Store(true)
	// Let the model deadline win before the independent owner detach cause.
	time.Sleep(600 * time.Millisecond)
	closed := make(chan struct{})
	go func() { h.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		outage.Store(false)
		unblock()
		<-closed
		t.Fatal("Expired model observation prevented Core replacement")
	}
	value, err := provider.Call(t.Context(), "domainObservations", "user-1", j.New("lookupCall", "expired-observer"))
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range values(objectValue(value).Get("active")) {
		if objectValue(raw).Get("outcome") != nil {
			t.Fatal("Detachment replaced accepted work with a timeout result")
		}
	}
	unblock()
	id := "job:" + h.root + ":expired-observer:summarize:tool-effect"
	returned := waitNativePhysicalReceipt(t, provider, id)
	if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", id, "receipt", returned.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}
