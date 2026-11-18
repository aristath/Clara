package domains

import (
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Preserve all former stop-scope reader variants against canonical records and
// actual native replay, rather than mocking the store and stream authorization.
func TestNativeManualReadersPreserveEveryPredecessorVisibilityCase(t *testing.T) {
	for _, row := range []struct {
		name, owner, trigger, book string
		visible, record, active    bool
	}{
		{"shared", "clara", "", "native-queue", true, true, true},
		{"owned", "user-1", "user-2", "native-queue", true, true, true},
		{"initiated", "user-2", "user-1", "native-queue", true, true, true},
		{"private", "user-2", "user-2", "native-queue", false, true, true},
		{"mismatched", "clara", "", "another", false, true, true},
		{"missing", "", "", "", false, false, true},
		{"inactive", "", "", "", false, false, false},
	} {
		t.Run(row.name, func(t *testing.T) {
			h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
			ops := []any{}
			if row.active {
				ops = append(ops, playbookRecord("enqueueWorkItem", j.New("id", "selected", "playbookId", "native-queue", "scheduleId", "playbook:native-queue:manual", "runAsUserId", "user-1")))
			}
			if row.record {
				ops = append(ops, playbookRecord("createPlaybookRun", j.New("id", "selected", "playbookId", row.book, "mode", "manual", "runAsUserId", row.owner, "triggeringUserId", row.trigger, "workItemId", "selected")))
			}
			if len(ops) > 0 {
				if reply := provider.records(ops); reply.Has("failure") {
					t.Fatal(string(j.Encode(reply)))
				}
			}
			if _, err := provider.Call(t.Context(), "contextProvider", "user-1", j.New("provider", "playbook-transport", "host", provider.id, "id", "selected", "stream", j.New("generation", "original", "status", "done", "events", []any{"data: {\"type\":\"done\",\"output\":\"accepted stream\"}\n\n"}, "tokenBuffers", []any{}, "dropped", float64(0)))); err != nil {
				t.Fatal(err)
			}
			receipt := nativePlaybookRequest(t, h, "GET", "/api/playbooks/native-queue/run", "", "user-1", true)
			value, err := j.Decode(receipt.Body.Bytes())
			var expected any
			if row.visible {
				expected = "selected"
			}
			if err != nil || receipt.Code != 200 || !j.DeepEqual(value, j.New("playbookRunId", expected)) {
				t.Fatal("receipt visibility changed", err, receipt.Code, receipt.Body.String())
			}
			stream := nativePlaybookRequest(t, h, "GET", "/api/playbooks/native-queue/run", "", "user-1", false)
			if row.visible {
				if stream.Code != 200 || !strings.Contains(stream.Body.String(), "accepted stream") {
					t.Fatal("authorized reader lost the original stream", stream.Code, stream.Body.String())
				}
			} else if stream.Code != 204 || stream.Body.Len() != 0 {
				t.Fatal("hidden or inactive stream leaked", stream.Code, stream.Body.String())
			}
		})
	}
}

func TestNativeManualCancellationSelectsOlderQueuedRunWithoutTouchingNewerRun(t *testing.T) {
	h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
	for _, id := range []string{"older", "newer"} {
		reply := provider.records([]any{
			playbookRecord("createPlaybookRun", j.New("id", id, "playbookId", "native-queue", "mode", "manual", "runAsUserId", "clara", "status", "queued", "workItemId", id)),
			playbookRecord("enqueueWorkItem", j.New("id", id, "playbookId", "native-queue", "scheduleId", "playbook:native-queue:manual", "runAsUserId", "clara")),
		})
		if reply.Has("failure") {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	for _, path := range []string{"/api/playbooks/another/run?runId=older", "/api/playbooks/native-queue/run?runId=missing"} {
		if reply := nativePlaybookRequest(t, h, "DELETE", path, "", "user-1", false); reply.Code != 404 {
			t.Fatal("missing/mismatched cancellation was accepted", reply.Code, reply.Body.String())
		}
	}
	if reply := nativePlaybookRequest(t, h, "DELETE", "/api/playbooks/native-queue/run?runId=older", "", "user-1", false); reply.Code != 204 {
		t.Fatal("selected queued cancellation failed", reply.Code, reply.Body.String())
	}
	for _, id := range []string{"older", "newer"} {
		value, err := provider.runtime.Read("getPlaybookRun", id)
		run := objectValue(value)
		work, workErr := provider.runtime.Read("getWorkItem", id)
		want := "queued"
		if id == "older" {
			want = "cancelled"
		}
		if err != nil || workErr != nil || run.Get("status") != want || objectValue(work).Get("status") != want {
			t.Fatal("cancellation changed the wrong canonical run/work", id, err, workErr, string(j.Encode(value)), string(j.Encode(work)))
		}
		if id == "older" && (run.Get("error") != "Manual playbook run cancelled before start" || objectValue(work).Get("error") != run.Get("error")) {
			t.Fatal("queued cancellation diagnostic changed", string(j.Encode(value)))
		}
	}
}

func TestNativeManualAdmissionRejectsExistingGuardOrQueuedWorkWithoutAnotherRun(t *testing.T) {
	for _, guarded := range []bool{true, false} {
		t.Run(map[bool]string{true: "guard", false: "queued"}[guarded], func(t *testing.T) {
			h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
			want := "active work item"
			if guarded {
				value, err := provider.Call(t.Context(), "playbookGuard", "user-1", j.New("op", "acquire", "playbookId", "native-queue", "run", j.New("source", "queued", "runId", "prior", "title", "Native queue")))
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if _, err := provider.Call(t.Context(), "playbookGuard", "user-1", j.New("op", "release", "token", objectValue(value).Get("token"))); err != nil {
						t.Error(err)
					}
				})
				want = "already running"
			} else {
				if reply := provider.records([]any{playbookRecord("enqueueWorkItem", j.New("id", "prior", "playbookId", "native-queue", "scheduleId", "manual", "runAsUserId", "user-1"))}); reply.Has("failure") {
					t.Fatal(string(j.Encode(reply)))
				}
			}
			response := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", `{}`, "user-1", true)
			if response.Code != 409 || !strings.Contains(response.Body.String(), want) {
				t.Fatal("conflicting admission was not refused", response.Code, response.Body.String())
			}
			runs, err := provider.runtime.Read("listPlaybookRuns")
			if err != nil || len(values(runs)) != 0 {
				t.Fatal("conflicting admission published another run", err, string(j.Encode(runs)))
			}
			if h.playbookQueue != nil {
				t.Fatal("rejected admission started another supervisor")
			}
		})
	}
}

func TestNativeQueueRejectsWholeInvalidBatchBeforeStartingOrAdmitting(t *testing.T) {
	for _, body := range []string{
		`[]`, `{"playbook":"native-queue","eligibleAt":123}`, `{"playbook":"native-queue","eligible_at":123}`,
		`{"playbook":"native-queue","inputs":[]}`, `{"playbook":"native-queue","priority":true}`,
		`[{"playbook":"native-queue"},{"inputs":{}}]`,
	} {
		t.Run(body, func(t *testing.T) {
			h, provider, _ := nativeManualFixture(t, `await finish({ok:true});`)
			before, err := provider.runtime.Read("listWorkItems")
			if err != nil {
				t.Fatal(err)
			}
			response := nativePlaybookRequest(t, h, "POST", "/api/playbook-queue", body, "user-1", false)
			after, err := provider.runtime.Read("listWorkItems")
			if err != nil || response.Code != 400 || !j.DeepEqual(before, after) || h.playbookQueue != nil {
				t.Fatal("invalid batch admitted work or started supervision", err, response.Code, response.Body.String(), string(j.Encode(after)))
			}
		})
	}
}
