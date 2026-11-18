package domains

import (
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPhysicalObservationPublishersAcknowledgeWithoutCopyingOtherInvocations(t *testing.T) {
	observations := newPhysicalObservations()
	previous := j.New("domain", "playbook-execution", "callId", "other", "request", strings.Repeat("retained ", 10000))
	observations.observe(j.New("pending", previous))
	next := j.New("domain", "playbook-action", "callId", "current", "completed", j.New("value", "Original output α🐾"))
	reply := observations.observe(j.New("pending", next, "ackOnly", true))
	if len(reply.Keys()) != 0 {
		t.Fatal("write-only publication copied unrelated invocation state")
	}
	next.Set("completed", nil)
	retained := observations.observe(j.New("lookupCall", "current"))
	if len(values(retained.Get("active"))) != 1 || objectValue(objectValue(values(retained.Get("active"))[0]).Get("completed")).Get("value") != "Original output α🐾" {
		t.Fatal("acknowledgement lost the immutable published outcome", string(j.Encode(retained)))
	}
	all := observations.observe(nil)
	if len(values(all.Get("active"))) != 2 || !j.DeepEqual(values(all.Get("active"))[0], previous) {
		t.Fatal("write-only acknowledgement changed ordinary observation semantics")
	}
	guard := j.New("path", "/retained", "id", "original")
	observations.observe(j.New("source", guard, "liveRun", j.New("userId", "user-1", "id", "live", "version", 1)))
	guards := observations.observe(j.New("fields", []any{"source"}))
	if !j.DeepEqual(guards.Get("source"), guard) || guards.Has("liveRuns") || len(values(guards.Get("active"))) != 0 {
		t.Fatal("preparing a guarded request copied unrelated live invocations", string(j.Encode(guards)))
	}
	if complete := observations.observe(nil); len(values(complete.Get("active"))) != 2 || len(values(complete.Get("liveRuns"))) != 1 {
		t.Fatal("reading guards discarded retained execution state")
	}
	if reply := observations.observe(j.New("settled", "current", "ackOnly", true)); len(reply.Keys()) != 0 {
		t.Fatal("settlement copied unrelated invocation state")
	}
	if remaining := values(observations.observe(nil).Get("active")); len(remaining) != 1 || !j.DeepEqual(remaining[0], previous) {
		t.Fatal("settlement discarded another accepted invocation")
	}
}

func TestPhysicalObservationsDoNotLeakAcceptedStateToObservers(t *testing.T) {
	observations := newPhysicalObservations()
	input := j.New("pending", j.New("callId", "accepted", "nativeModel", j.New("operation", "request", "reply", j.New("content", "Saved answer"))))
	observations.observe(input)
	objectValue(objectValue(input.Get("pending")).Get("nativeModel")).Set("reply", nil)
	reply := observations.observe(j.New("lookupCall", "accepted"))
	objectValue(values(reply.Get("active"))[0]).Set("nativeModel", nil)
	current := observations.observe(j.New("lookupCall", "accepted"))
	if objectValue(objectValue(values(current.Get("active"))[0]).Get("nativeModel")).Get("reply") == nil {
		t.Fatal("an input or observer mutation discarded the retained model reply")
	}
}

func TestRetainedChatRejectsOldCoreAndOutOfOrderContinuations(t *testing.T) {
	observations := newPhysicalObservations()
	live := j.New("userId", "user-1", "id", "original", "executionHost", "first", "version", float64(1))
	frame := j.New("domain", "chat-runtime", "callId", "chat-runtime:user-1:original", "user", "user-1", "runId", "original", "executionHost", "first", "version", float64(4))
	observations.observe(j.New("liveRun", live, "pending", frame))
	live = live.Copy().Merge(j.New("executionHost", "replacement", "version", float64(2)))
	accepted := frame.Copy().Merge(j.New("executionHost", "replacement", "version", float64(5), "outcome", j.New("status", "done")))
	observations.observe(j.New("liveRun", live, "pending", accepted))
	for _, stale := range []*j.Object{
		frame.Copy().Merge(j.New("version", float64(100))),
		accepted.Copy().Merge(j.New("version", float64(3))),
		accepted.Copy().Merge(j.New("version", float64(6), "outcome", nil)),
	} {
		observations.observe(j.New("pending", stale))
		rows := values(observations.observe(j.New("lookupCall", frame.Get("callId"))).Get("active"))
		if len(rows) != 1 || !j.DeepEqual(rows[0], accepted) {
			t.Fatal("A stale observer discarded the accepted continuation", rows)
		}
	}
}

func TestNativeObservationsDoNotResurrectASettledExecutionWaiter(t *testing.T) {
	observations := newPhysicalObservations()
	wait := j.New("domain", "execution-host", "callId", "original-waiter", "command", "wait")
	result := wait.Copy().Merge(j.New("command", "result", "result", "Original result"))
	observations.observe(j.New("pending", wait))
	observations.observe(j.New("pending", result))
	observations.observe(j.New("pending", result.Copy().Merge(j.New("result", "Delayed replacement"))))
	if frames := values(observations.observe(j.New("lookupCall", "original-waiter")).Get("active")); len(frames) != 1 || !j.DeepEqual(frames[0], result) {
		t.Fatal("a delayed result replaced the original waiter")
	}
	observations.observe(j.New("settled", "original-waiter"))
	if frames := values(observations.observe(j.New("pending", result)).Get("active")); len(frames) != 0 {
		t.Fatal("a late publisher recreated a settled waiter")
	}
}

func TestPhysicalAuthenticationObservationsKeepPositiveGuards(t *testing.T) {
	observations := newPhysicalObservations()
	if observations.observeAuthentication("", nil) != nil {
		t.Fatal("reading an unknown authentication guard invented initialization")
	}
	first := j.New("directory", j.New("path", "/root/shared", "id", "original"), "securityKnown", true)
	observations.observeAuthentication("", first)
	objectValue(first.Get("directory")).Set("id", "caller mutation")
	observations.observeAuthentication("", j.New("directory", j.New("path", "/root/shared", "id", "replacement"), "securityKnown", false, "profilesKnown", true))
	current := observations.observeAuthentication("", nil)
	if objectValue(current.Get("directory")).Get("id") != "original" || current.Get("securityKnown") != true || current.Get("profilesKnown") != true {
		t.Fatal("a delayed or replaced source erased a positive authentication observation")
	}
	current.Set("securityKnown", false)
	if observations.observeAuthentication("", nil).Get("securityKnown") != true {
		t.Fatal("authentication observation exposed mutable state")
	}
	observations.observeAuthentication("/other/shared", j.New("directory", j.New("path", "/other/shared", "id", "other")))
	if objectValue(observations.observeAuthentication("/other/shared", nil).Get("directory")).Get("id") != "other" ||
		objectValue(observations.observeAuthentication("", nil).Get("directory")).Get("id") != "original" {
		t.Fatal("authentication contexts shared a source guard")
	}
}

func TestPhysicalObservationsKeepPositiveChildrenAndCanonicalDefinitionDeletions(t *testing.T) {
	observations := newPhysicalObservations()
	root := j.New("path", "/retained", "id", "original-root")
	shared := j.New("path", "/retained/shared", "id", "original-shared")
	observations.observe(j.New("source", root))
	observations.observe(j.New("source", root.Copy().Merge(j.New("shared", shared, "phoneLink", true))))
	observations.observe(j.New("source", root))
	observations.observe(j.New("source", root.Copy().Merge(j.New("shared", shared.Copy().Merge(j.New("id", "replacement"))))))
	if actual := observations.observe(nil).Get("source"); !j.DeepEqual(actual, root.Copy().Merge(j.New("shared", shared, "phoneLink", true))) {
		t.Fatal("Delayed root observations replaced positive children", string(j.Encode(actual)))
	}
	before := j.New("owner", "definitions:100:original", "version", float64(3), "roots", j.New("copied", j.New("files", []any{"tools.json"})))
	deleted := before.Copy().Merge(j.New("version", float64(4), "roots", j.New("copied", j.New("files", []any{}))))
	for _, incoming := range []*j.Object{before, deleted, before} {
		observations.observe(j.New("definitionSources", incoming))
	}
	if actual := observations.observe(nil).Get("definitionSources"); !j.DeepEqual(actual, deleted) {
		t.Fatal("Delayed observations resurrected a deleted definition file", string(j.Encode(actual)))
	}
	restored := deleted.Copy().Merge(j.New("owner", "definitions:200:replacement", "version", float64(1)))
	observations.observe(j.New("definitionSources", restored))
	observations.observe(j.New("definitionSources", before.Copy().Merge(j.New("version", float64(99)))))
	if actual := observations.observe(nil).Get("definitionSources"); !j.DeepEqual(actual, restored) {
		t.Fatal("An older owner replaced the restored definition inventory", string(j.Encode(actual)))
	}
}

func TestPhysicalObservationsRetainReturnedModelRepliesUntilTheNextOperation(t *testing.T) {
	observations := newPhysicalObservations()
	registration := j.New("domain", "tool-invoke", "callId", "run:model", "nativeModel", j.New("operation", "model:1"))
	returned := registration.Copy().Merge(j.New("nativeModel", j.New("operation", "model:1", "reply", j.New("status", "done", "value", j.New("content", "Accepted answer")))))
	observations.observe(j.New("pending", returned))
	for _, pending := range []*j.Object{registration, j.New("domain", "tool-invoke", "callId", "run:model")} {
		observations.observe(j.New("pending", pending))
		if actual := values(observations.observe(j.New("lookupCall", "run:model")).Get("active")); len(actual) != 1 || !j.DeepEqual(actual[0], returned) {
			t.Fatal("Delayed registration discarded a returned model reply", string(j.Encode(actual)))
		}
	}
	next := registration.Copy().Merge(j.New("nativeModel", j.New("operation", "model:2")))
	observations.observe(j.New("pending", next))
	if actual := values(observations.observe(j.New("lookupCall", "run:model")).Get("active")); len(actual) != 1 || !j.DeepEqual(actual[0], next) {
		t.Fatal("A returned reply blocked the next model operation", string(j.Encode(actual)))
	}
	completed := next.Copy().Merge(j.New("completed", j.New("error", "Original uncertain exchange", "outcomeUnknown", true)))
	observations.observe(j.New("pending", completed))
	observations.observe(j.New("pending", returned))
	if actual := values(observations.observe(j.New("lookupCall", "run:model")).Get("active")); len(actual) != 1 || !j.DeepEqual(actual[0], completed) {
		t.Fatal("A stale reply replaced the final uncertain outcome", string(j.Encode(actual)))
	}
	terminal := completed.Copy().Merge(j.New("stage", "workflow-result", "completed", j.New("result", "Retained final output")))
	observations.observe(j.New("pending", terminal))
	if actual := values(observations.observe(j.New("lookupCall", "run:model")).Get("active")); len(actual) != 1 || !j.DeepEqual(actual[0], terminal) {
		t.Fatal("Final workflow publication could not advance its accepted reply", string(j.Encode(actual)))
	}
	observations.observe(j.New("settled", "run:model"))
	if actual := values(observations.observe(nil).Get("active")); len(actual) != 0 {
		t.Fatal("Settled invocation was retained", string(j.Encode(actual)))
	}
}

func TestPhysicalLiveRunObservationsAreOrderedAndScopedToTheirProfile(t *testing.T) {
	observations := newPhysicalObservations()
	earlier := j.New("id", "same-run", "userId", "user-1", "version", float64(3), "pendingMessageEvents", []any{j.New("type", "text", "text", "saved")})
	completed := earlier.Copy().Merge(j.New("version", float64(4), "status", "done", "pendingMessageEvents", []any{}))
	other := earlier.Copy().Merge(j.New("userId", "other", "version", float64(1)))
	for _, live := range []*j.Object{earlier, completed, other, earlier} {
		observations.observe(j.New("liveRun", live))
	}
	if actual := observations.observe(nil).Get("liveRuns"); !j.DeepEqual(actual, []any{completed, other}) {
		t.Fatal("Live run observations lost profile isolation or terminal ordering", string(j.Encode(actual)))
	}
	if observations.observe(j.New("lookupCall", "unrelated")).Has("liveRuns") {
		t.Fatal("An invocation lookup copied unrelated live runs")
	}
}
