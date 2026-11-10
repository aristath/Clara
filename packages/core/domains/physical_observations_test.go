package domains

import (
	"os"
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

func TestPhysicalObservationsMatchIndependentTSPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/physical-observations-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	if fixture.Get("predecessor") != "7060c695f89bdbfe143c9f084e9a901a92f9f4a9" || fixture.Get("node") != "v24.22.2" {
		t.Fatal("independent predecessor provenance changed")
	}
	for _, group := range values(fixture.Get("groups")) {
		group := objectValue(group)
		t.Run(stringValue(group.Get("name")), func(t *testing.T) {
			observations := newPhysicalObservations()
			for index, value := range values(group.Get("cases")) {
				test := objectValue(value)
				actual := observations.observe(objectValue(test.Get("input")))
				if !j.DeepEqual(actual, test.Get("expected")) {
					t.Fatalf("case %d\nactual: %s\nexpected: %s", index, j.Encode(actual), j.Encode(test.Get("expected")))
				}
			}
		})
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
