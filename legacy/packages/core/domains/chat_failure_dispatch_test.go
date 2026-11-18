package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Change canonical facts after planning but before admission, using the real
// provider-observation boundary rather than replacing the native dispatcher.
func TestNativeFailureDispatchRechecksAdmissionAndContinuesHealthyPlans(t *testing.T) {
	for _, mode := range []string{"cancelled", "acknowledged", "sibling", "newer-input", "unavailable-first", "continuation"} {
		t.Run(mode, func(t *testing.T) {
			var mu sync.Mutex
			requests := []any{}
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				mu.Lock()
				requests = append(requests, objectValue(j.Clone(input)))
				mu.Unlock()
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Recovered outcome.\"}}]}\n\ndata: [DONE]\n\n")
			})
			// This fixture drives the admission window itself; the independent
			// supervisor must not consume its staged failures concurrently.
			h.ConfigureExecution(nil)
			if mode == "continuation" {
				for name, content := range map[string]string{
					"CONTEXT.md":                   "{{AGENT_INSTRUCTIONS}} {{SKILL}}" + fixtureContextTemplate(t, "Native continuation "),
					"agents/chosen-agent.md":       "---\nname: chosen-agent\n---\nORIGIN_AGENT_MARKER",
					"skills/chosen-skill/SKILL.md": "---\nname: Chosen skill\n---\nORIGIN_SKILL_MARKER",
				} {
					path := filepath.Join(h.root, name)
					if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, []byte(content), 0600); err != nil {
						t.Fatal(err)
					}
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if _, err := h.chatExecutionOwner(ctx, "user-1", j.New()); err != nil {
				t.Fatal(err)
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "userId", "user-1", "now", float64(1000))
			messages := map[string]any{}
			for _, session := range []string{"parent", "worker", "healthy"} {
				q := fields.Copy().Merge(j.New("sessionId", session))
				if _, err := h.conversationState("mutation", q.Copy().Merge(j.New("command", "create", "name", session))); err != nil {
					t.Fatal(err)
				}
				value, err := h.conversationState("mutation", q.Copy().Merge(j.New("command", "append", "role", "assistant", "content", "Accepted work", "requestId", session)))
				if err != nil {
					t.Fatal(err)
				}
				messages[session] = objectValue(objectValue(value).Get("value")).Get("id")
			}
			origin := h.liveRuns.Call(ctx, fields.Copy().Merge(j.New("command", "create", "id", "origin", "sessionId", "worker", "executionHost", h.chatOwner)))
			if origin.Has("error") {
				t.Fatal(string(j.Encode(origin)))
			}
			makeJob := func(session, call, run, text string) *j.Object {
				t.Helper()
				owner := j.New("userId", "user-1", "sessionId", session, "messageId", messages[session], "runId", run, "workspace", h.root)
				if mode == "continuation" {
					owner.Set("continuation", j.New("agentId", "chosen-agent", "skillId", "chosen-skill", "maxTokens", float64(256), "temperature", 0.37))
				}
				value, err := h.jobCall("user-1", "create", j.New("name", "fixture", "callId", call, "args", j.New(), "owner", owner, "resources", []any{}, "dependencies", []any{}))
				if err != nil {
					t.Fatal(err)
				}
				job := objectValue(value)
				if _, err := h.jobCall("user-1", "finish", job.Get("id"), "failed", j.New("ok", false, "text", text)); err != nil {
					t.Fatal(err)
				}
				return job
			}
			job := makeJob("parent", "accepted", "origin", "Original accepted failure")
			if mode == "sibling" {
				makeJob("parent", "sibling", "absent-origin", "Healthy accepted failure")
			} else if mode == "unavailable-first" {
				makeJob("healthy", "healthy", "absent-origin", "Healthy accepted failure")
			}
			before, err := h.contextDocument(fields.Copy().Merge(j.New("sessionId", "parent")))
			if err != nil {
				t.Fatal(err)
			}
			original, lists := h.effect, 0
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				if action == "jobProvider" && objectValue(args).Get("command") == "list" {
					lists++
					if lists == 2 {
						switch mode {
						case "cancelled", "sibling":
							reply := h.liveRuns.Call(ctx, j.New("command", "finish", "userId", user, "id", "origin", "executionHost", h.chatOwner, "status", "cancelled"))
							if reply.Has("error") {
								return nil, errors.New(stringValue(reply.Get("error")))
							}
						case "acknowledged":
							events, err := h.jobCall(user, "claimFailures", "parent", "retiring")
							if err != nil {
								return nil, err
							}
							ids := []any{}
							for _, event := range values(events) {
								ids = append(ids, objectValue(event).Get("id"))
							}
							if _, err := h.jobCall(user, "ackFailures", ids, "retiring"); err != nil {
								return nil, err
							}
						case "newer-input":
							if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "sessionId", "parent", "requestId", "newer-input", "content", "Newer user input", "options", "{}"))); err != nil {
								return nil, err
							}
						case "unavailable-first":
							return nil, errors.New("Storage temporarily unavailable")
						}
					}
				}
				return original(ctx, action, user, args)
			}
			err = h.dispatchToolFailures(ctx, "user-1")
			if (err != nil) != (mode == "unavailable-first") || lists < 2 {
				t.Fatal("native dispatch did not exercise the planned admission window", err, lists)
			}
			if mode == "cancelled" || mode == "acknowledged" || mode == "newer-input" {
				after, readErr := h.contextDocument(fields.Copy().Merge(j.New("sessionId", "parent")))
				mu.Lock()
				count := len(requests)
				mu.Unlock()
				transcript := func(chat *j.Object) []any {
					rows := []any{}
					for _, value := range values(chat.Get("messages")) {
						row := objectValue(value).Copy()
						row.Del("actions") // An explicit ACK updates its embedded job.
						rows = append(rows, row)
					}
					return rows
				}
				if readErr != nil || string(j.Encode(transcript(before))) != string(j.Encode(transcript(after))) || count != 0 {
					t.Fatal("rejected continuation allocated a reply or invoked a model", readErr, after, count)
				}
			} else {
				for {
					mu.Lock()
					count := len(requests)
					mu.Unlock()
					if count > 0 {
						break
					}
					if err := executionPause(ctx, 10*time.Millisecond, nil); err != nil {
						t.Fatal("healthy continuation was stranded", err)
					}
				}
				session := "parent"
				if mode == "unavailable-first" {
					session = "healthy"
				}
				run, err := h.liveRuns.Lookup("user-1", session, "")
				if err != nil || run == nil {
					t.Fatal("native continuation was not registered", err, run)
				}
				if err := h.waitChatRun(ctx, "user-1", stringValue(run.Get("id"))); err != nil {
					t.Fatal(err)
				}
				mu.Lock()
				defer mu.Unlock()
				wire := string(j.Encode(requests))
				if len(requests) != 1 || !strings.Contains(wire, "accepted failure") || mode == "sibling" && strings.Contains(wire, "Original accepted failure") || mode == "continuation" && (objectValue(requests[0]).Get("max_tokens") != float64(256) || objectValue(requests[0]).Get("temperature") != 0.37) {
					t.Fatal("native continuation lost grouping, source eligibility or request controls", wire)
				}
				if mode == "continuation" && (!strings.Contains(wire, "ORIGIN_AGENT_MARKER") || !strings.Contains(wire, "ORIGIN_SKILL_MARKER")) {
					t.Fatal("Continuation lost its originating agent or skill", wire)
				}
			}
			result, err := h.jobCall("user-1", "getResult", job.Get("id"))
			if err != nil || objectValue(result).Get("text") != "Original accepted failure" {
				t.Fatal("admission discarded accepted output", err, result)
			}
		})
	}
}
