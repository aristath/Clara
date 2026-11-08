package domains

import (
	"context"
	"fmt"
	"os"
	"testing"
	"testing/synctest"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookStreamActualPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/playbook-stream-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	if objectValue(fixture).Get("predecessor") != "0f30d6c1c16c2bb7eb8f4d83d64691bff7548547" {
		t.Fatal("predecessor provenance changed")
	}
	for _, value := range values(objectValue(fixture).Get("cases")) {
		test := objectValue(value)
		t.Run(stringValue(test.Get("name")), func(t *testing.T) {
			h := New(t.TempDir(), "", "user-1", nil)
			defer h.Close()
			counter := 0
			call := func(command string, fields ...any) *j.Object {
				counter++
				if command == "next" {
					state, _ := h.watchPlaybookStream("original", "fixture")
					return nextPlaybookStream(state, objectValue(j.New(fields...).Get("cursor")))
				}
				reply := h.privateDomainCall(t.Context(), j.New("domain", "playbook-stream", "host", "original", "id", "fixture", "callId", fmt.Sprint(counter), "command", command).Merge(j.New(fields...)))
				if reply.Has("error") {
					t.Fatal(reply)
				}
				return objectValue(reply.Get("result"))
			}
			call("start")
			lines := []any{}
			for _, event := range values(test.Get("events")) {
				state := objectValue(call("emit", "event", event).Get("stream"))
				lines = append(lines, state.Get("line"))
			}
			if test.Get("abort") == true {
				call("abort")
			}
			if status := test.Get("finish"); status != nil {
				state := objectValue(call("finish", "status", status).Get("stream"))
				lines = append(lines, state.Get("line"))
				if delay := contextNumber(state.Get("expiresAt")) - float64(time.Now().UnixMilli()); delay < 299000 || delay > 300000 {
					t.Fatal("finished replay expiry changed", delay)
				}
			}
			replay := call("replay")
			state := objectValue(replay.Get("stream"))
			expected := objectValue(test.Get("expected"))
			var cursor any
			frames := []any{}
			for range values(expected.Get("sourceFrames")) {
				next := call("next", "cursor", cursor)
				cursor = next.Get("cursor")
				frames = append(frames, next.Get("frame"))
			}
			final := call("next", "cursor", cursor)
			if final.Get("frame") != nil {
				t.Fatal("native source produced an extra replay frame")
			}
			buffers := j.New()
			for _, value := range values(state.Get("tokenBuffers")) {
				entry := values(value)
				buffers.Set(stringValue(entry[0]), entry[1])
			}
			got := j.New("status", state.Get("status"), "events", state.Get("events"), "dropped", state.Get("dropped"), "aborted", state.Get("aborted"), "tokenBuffers", buffers, "lines", lines, "replay", replay.Get("lines"), "done", replay.Get("done"), "sourceFrames", frames, "sourceDone", final.Get("done"))
			want := expected.Without("expiryDelays")
			if !j.DeepEqual(got, want) {
				// Avoid printing the full 1000-event/UTF-16 oracle on failure.
				for _, key := range want.Keys() {
					if !j.DeepEqual(got.Get(key), want.Get(key)) {
						t.Errorf("predecessor %s differs", key)
					}
				}
			}
		})
	}
}

func TestPlaybookStreamLostReplyAndCoreReplacement(t *testing.T) {
	h := New(t.TempDir(), "", "user-1", nil)
	root := h.root
	base := j.New("host", "original", "id", "run")
	created := objectValue(h.playbookStreamCall(base.Copy().Merge(j.New("command", "start", "callId", "start"))).Get("result"))
	before := created.Get("stream")
	request := base.Copy().Merge(j.New("command", "emit", "callId", "one", "stream", before, "event", j.New("type", "node:token", "id", "a", "text", "accepted")))
	first := h.playbookStreamCall(request)
	if second := h.playbookStreamCall(request); !j.DeepEqual(first, second) {
		t.Fatal("lost token reply was appended again")
	}
	retained := objectValue(first.Get("result")).Get("stream")
	h.Close()
	replacement := New(root, "", "user-1", nil)
	defer replacement.Close()
	// A lost reply across Core death can also replay from the retained pre-call
	// snapshot: no external work is performed by a stream mutation.
	if replayed := replacement.playbookStreamCall(request); !j.DeepEqual(replayed, first) {
		t.Fatal("Core replacement changed the accepted event", string(j.Encode(replayed)))
	}
	restored := replacement.playbookStreamCall(base.Copy().Merge(j.New("command", "get", "stream", retained)))
	if !j.DeepEqual(objectValue(restored.Get("result")).Get("stream"), retained) {
		t.Fatal("replacement lost the retained stream")
	}
	foreign := replacement.playbookStreamCall(j.New("host", "another-provider", "id", "run", "command", "get"))
	if foreign.Get("result") != nil {
		t.Fatal("another execution provider borrowed a replay")
	}
}

func TestPlaybookStreamExpiryAndRegistrationLifetime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		expired := make(chan *j.Object, 3)
		h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
			if action == "contextProvider" {
				expired <- objectValue(args)
			}
			return j.New(), nil
		})
		defer h.Close()
		base := j.New("host", "original", "id", "run")
		call := func(command, id string) *j.Object {
			return h.playbookStreamCall(base.Copy().Merge(j.New("command", command, "callId", id, "status", "done")))
		}
		call("start", "first")
		first := objectValue(call("finish", "finish-first").Get("result")).Get("stream")
		time.Sleep(4 * time.Minute)
		call("start", "second")
		time.Sleep(time.Minute)
		synctest.Wait()
		if call("get", "get-second").Get("result") == nil {
			t.Fatal("old expiry deleted the new registration")
		}
		select {
		case <-expired:
			t.Fatal("old registration notified the new transport")
		default:
		}
		finished := objectValue(call("finish", "finish-second").Get("result")).Get("stream")
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		if state := call("get", "expired").Get("result"); state != nil {
			t.Fatal("finished stream did not expire")
		}
		select {
		case notice := <-expired:
			if notice.Get("generation") != "second" || notice.Get("host") != "original" {
				t.Fatal("expiry lost its registration identity")
			}
		default:
			t.Fatal("native expiry did not release its transport")
		}
		for _, snapshot := range []any{first, finished} {
			if restored := h.playbookStreamCall(base.Copy().Merge(j.New("command", "get", "stream", snapshot))); restored.Get("result") != nil {
				t.Fatal("an expired retained snapshot resurrected replay")
			}
		}
	})
}

func TestPlaybookStreamSlowSubscriberGetsExplicitReplayGap(t *testing.T) {
	h := New(t.TempDir(), "", "user-1", nil)
	defer h.Close()
	base := j.New("host", "original", "id", "run")
	call := func(command string, fields ...any) *j.Object {
		if command == "next" {
			state, _ := h.watchPlaybookStream("original", "run")
			return nextPlaybookStream(state, objectValue(j.New(fields...).Get("cursor")))
		}
		return objectValue(h.playbookStreamCall(base.Copy().Merge(j.New("command", command)).Merge(j.New(fields...))).Get("result"))
	}
	call("start", "callId", "start")
	call("emit", "callId", "event:0", "event", j.New("type", "node:start", "id", "zero"))
	first := call("next")
	cursor := first.Get("cursor")
	for i := range 1001 {
		call("emit", "callId", fmt.Sprint("event:", i+1), "event", j.New("type", "node:start", "id", fmt.Sprint(i)))
	}
	gap := call("next", "cursor", cursor)
	if gap.Get("done") != true || !j.DeepEqual(gap.Get("frame"), j.New("type", "error", "status", 409, "error", "Playbook replay is unavailable; reload saved run state")) {
		t.Fatal("a slow subscriber silently skipped events", string(j.Encode(gap)))
	}
}

func TestNativePlaybookSourceDisconnectLeavesExecutionRunning(t *testing.T) {
	h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action != "contextProvider" || user != "user-1" || q.Get("provider") != "playbook-stream" || q.Get("id") != "run" {
			t.Errorf("unexpected playbook data request %s %s %s", action, user, j.Encode(q))
		}
		return j.New("host", "physical", "record", j.New("id", "run", "playbookId", "recipe", "runAsUserId", "user-1")), nil
	})
	defer h.Close()
	base := j.New("host", "physical", "id", "run")
	h.playbookStreamCall(base.Copy().Merge(j.New("command", "start", "callId", "start")))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	frames := h.liveSourceFrames(ctx, "user-1", j.New("channel", "playbook", "playbookId", "recipe", "runId", "run"), make(chan struct{}, 1))
	select {
	case ready := <-frames:
		if ready.Get("available") != true || objectValue(ready.Get("record")).Get("runAsUserId") != "user-1" {
			t.Fatal("native source lost the canonical record", ready)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native source did not attach")
	}
	// Tokens emitted after subscription must wake the native source directly,
	// without a Node stream producer or an additional copy of the replay.
	h.playbookStreamCall(base.Copy().Merge(j.New("command", "emit", "callId", "token", "event", j.New("type", "node:token", "id", "step", "text", "accepted"))))
	select {
	case frame := <-frames:
		if frame.Get("data") != streamLine(j.New("type", "node:token", "id", "live", "text", "accepted", "replace", true)) {
			t.Fatal("native source did not publish its live snapshot", frame)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native source did not wake")
	}
	cancel()
	select {
	case _, open := <-frames:
		if open {
			t.Fatal("disconnected source retained an unexpected frame")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native subscription did not release")
	}
	state, _ := h.watchPlaybookStream("physical", "run")
	if state.Get("status") != "running" || state.Get("aborted") != false {
		t.Fatal("disconnect cancelled useful execution", string(j.Encode(state)))
	}
}

func TestPlaybookStreamReplacementRestoresExpiryWithoutAnotherStreamRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		original := New(t.TempDir(), "", "user-1", nil)
		base := j.New("host", "physical", "id", "run")
		original.playbookStreamCall(base.Copy().Merge(j.New("command", "start", "callId", "start")))
		reply := original.playbookStreamCall(base.Copy().Merge(j.New("command", "finish", "status", "done", "callId", "finish")))
		snapshot := objectValue(reply.Get("result")).Get("stream")
		original.Close()
		time.Sleep(2 * time.Minute)
		expired := make(chan *j.Object, 2)
		old := objectValue(j.Clone(snapshot)).Merge(j.New("generation", "expired-before-replacement", "expiresAt", time.Now().Add(-time.Minute).UnixMilli()))
		observations := []any{base.Copy().Merge(j.New("stream", snapshot)), j.New("host", "physical", "id", "old", "stream", old)}
		replacement := New(original.root, "", "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
			if action == "domainObservations" {
				return j.New("playbookStreams", observations), nil
			}
			if action == "contextProvider" && objectValue(args).Get("provider") == "playbook-stream-expired" {
				expired <- objectValue(args)
				return nil, nil
			}
			t.Errorf("unexpected restoration effect %s", action)
			return nil, nil
		})
		defer replacement.Close()
		if err := replacement.restoreObservations(t.Context()); err != nil {
			t.Fatal(err)
		}
		select {
		case notice := <-expired:
			if notice.Get("id") != "old" || notice.Get("generation") != "expired-before-replacement" {
				t.Fatal("wrong expired observation retired", notice)
			}
		default:
			t.Fatal("replacement retained an already expired transport")
		}
		// No subsequent stream read is needed to re-arm native expiry.
		time.Sleep(3 * time.Minute)
		synctest.Wait()
		select {
		case notice := <-expired:
			if notice.Get("id") != "run" || notice.Get("generation") != "start" {
				t.Fatal("replacement changed replay expiry", notice)
			}
		default:
			t.Fatal("replacement lost the stream expiry timer")
		}
	})
}
