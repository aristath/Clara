package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	lighting "github.com/aristath/go-lighting"
	"github.com/aristath/go-lighting/lightingtest"
	j "github.com/aristath/go-storage/jsonvalue"
)

func nativeLightingFixture(t *testing.T, source string) (*Handler, *ExecutionProvider, *lightingtest.SDK, string) {
	t.Helper()
	sdk := lightingtest.NewSDK(t)
	h, p, book := nativeManualFixture(t, source)
	for _, user := range []string{"user-1", "clara"} {
		if err := os.MkdirAll(filepath.Join(h.root, "users", user), 0700); err != nil {
			t.Fatal(err)
		}
	}
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
	p.lighting.Shutdown()
	p.lighting = lighting.NewApplication(context.Background(), filepath.Join(h.root, "lighting", "animations"), sdk.Address)
	// Foreground delivery can precede its physical acknowledgement. Let that
	// acknowledgement settle before the fixture detaches its final Core owner.
	t.Cleanup(func() {
		h.executionMu.Lock()
		x := h.execution
		h.executionMu.Unlock()
		if x == nil || x.host.ObservationContext().Err() != nil {
			return
		}
		deadline := time.Now().Add(5 * time.Second)
		for !x.host.Idle() {
			if time.Now().After(deadline) {
				t.Error("native lighting job acknowledgement did not settle")
				return
			}
			time.Sleep(time.Millisecond)
		}
	})
	return h, p, sdk, book
}

func dispatchLightingTool(t *testing.T, h *Handler, p *ExecutionProvider, name string, args *j.Object) *j.Object {
	t.Helper()
	x, err := h.chatExecutionOwner(t.Context(), "user-1", j.New("executionHost", p.id))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	job, err := profile.Dispatch(t.Context(), j.New("name", name, "callId", uuid(), "args", args, "owner", j.New("userId", "user-1", "runId", uuid(), "profile", "playbooks", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil || job.Get("status") != "succeeded" {
		t.Fatal("native lighting tool failed", err, string(j.Encode(job)))
	}
	return objectValue(job.Get("result"))
}

func TestNativeLightingToolsUseOneSDKOwnerWithoutLegacyEffects(t *testing.T) {
	h, p, sdk, _ := nativeLightingFixture(t, `await finish({ok:true});`)
	result := dispatchLightingTool(t, h, p, "control_lighting", j.New("animation", j.New("type", "heartbeat", "colors", []any{"#000000", "#aaaaaa"}, "rate", "90")))
	if result.Get("text") != "heartbeat started at 90 heartbeats per minute." || objectValue(result.Get("data")).Get("playing") != true {
		t.Fatal("original heartbeat receipt changed", string(j.Encode(result)))
	}
	animation := objectValue(objectValue(result.Get("data")).Get("animation"))
	if animation.Get("name") != "heartbeat" || animation.Get("rate") != float64(90) || !j.DeepEqual(animation.Get("colors"), []any{"000000", "aaaaaa"}) {
		t.Fatal(string(j.Encode(animation)))
	}
	dispatchLightingTool(t, h, p, "control_lighting", j.New("action", "stop"))
	otherFan := sdk.Colors()[12:]
	dispatchLightingTool(t, h, p, "control_lighting", j.New("color", "#aaaaaa", "target", "top"))
	if !reflect.DeepEqual(otherFan, sdk.Colors()[12:]) {
		t.Fatal("unrelated fan was corrupted")
	}
	count := len(sdk.Writes())
	if dispatchLightingTool(t, h, p, "control_lighting", j.New()).Get("ok") != true || len(sdk.Writes()) != count {
		t.Fatal("read-only status changed hardware")
	}
	if !strings.Contains(stringValue(dispatchLightingTool(t, h, p, "control_lighting", j.New("action", "stop")).Get("text")), "holding the last frame") {
		t.Fatal("stop receipt changed")
	}
	if dispatchLightingTool(t, h, p, "control_lighting", j.New("action", "off")).Get("text") != "Case lighting is off." {
		t.Fatal("off receipt changed")
	}
	for _, color := range sdk.Colors() {
		if color != "000000" {
			t.Fatal("off did not finish its original frame")
		}
	}
	before := dispatchLightingTool(t, h, p, "led_animations", j.New())
	if len(values(objectValue(before.Get("data")).Get("animations"))) != 5 {
		t.Fatal("builtin list changed")
	}
	value := j.New("name", "authored", "description", "Two colors", "repeat", 0, "steps", []any{j.New("colors", []any{"123456", "abcdef"}, "hold_ms", 100)})
	count = len(sdk.Writes())
	if dispatchLightingTool(t, h, p, "led_animation_save", value).Get("text") != "Saved LED animation authored; playback has not changed." || len(sdk.Writes()) != count {
		t.Fatal("saving affected playback or its receipt")
	}
	data, err := os.ReadFile(filepath.Join(h.root, "lighting", "animations", "authored.json"))
	saved, decodeErr := j.Decode(data)
	if err != nil || decodeErr != nil || objectValue(saved).Get("name") != "authored" {
		t.Fatal("saved program missing", err)
	}
	listed := dispatchLightingTool(t, h, p, "led_animations", j.New("name", "authored"))
	if objectValue(values(objectValue(listed.Get("data")).Get("animations"))[0]).Get("source") != "saved" {
		t.Fatal("named saved source changed")
	}
	if objectValue(dispatchLightingTool(t, h, p, "led_animation_play", j.New("name", "authored")).Get("data")).Get("playing") != true {
		t.Fatal("named playback did not start")
	}
	if dispatchLightingTool(t, h, p, "led_status", j.New()).Get("ok") != true {
		t.Fatal("legacy status failed")
	}
	if dispatchLightingTool(t, h, p, "led_stop", j.New()).Get("text") != "LED playback stopped; the last colors remain displayed." {
		t.Fatal("legacy stop receipt changed")
	}
	dispatchLightingTool(t, h, p, "led_set", j.New("colors", []any{"112233", "445566"}))
	colors := sdk.Colors()
	if colors[0] != "112233" || colors[12] != "445566" {
		t.Fatal(colors)
	}
	dispatchLightingTool(t, h, p, "led_stop", j.New("off", true))
	for _, color := range sdk.Colors() {
		if color != "000000" {
			t.Fatal("legacy off changed")
		}
	}
}

func TestNativeLightingRetainsRawAcceptedResultAcrossObservationAndCancellation(t *testing.T) {
	_, p, sdk, _ := nativeLightingFixture(t, `await finish({ok:true});`)
	input := physicalTestInput("lighting")
	objectValue(input.Get("effect")).Merge(j.New("method", "set", "args", []any{j.New("color", "aaaaaa", "target", "top")}))
	start := j.New("command", "start", "id", "original-lighting", "input", input)
	if _, err := p.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
		t.Fatal(err)
	}
	first := waitNativePhysicalReceipt(t, p, "original-lighting")
	if first.Has("failure") {
		t.Fatal(string(j.Encode(first)))
	}
	if len(sdk.Writes()) != 1 {
		t.Fatal("set wrote more than one accepted frame")
	}
	if _, err := p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "cancel", "id", "original-lighting")); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		value, err := p.Call(t.Context(), "jobProvider", "user-1", start)
		if err != nil || !j.DeepEqual(value, first) || len(sdk.Writes()) != 1 {
			t.Fatal("observer replay or abort repeated accepted SDK work", err)
		}
	}
	for _, color := range sdk.Colors()[12:] {
		if color != "000080" {
			t.Fatal("set changed the other fan")
		}
	}
	if _, err := p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original-lighting", "receipt", first.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
}

func TestNativeLightingRejectsAmbiguousCallsBeforeHardwareAccess(t *testing.T) {
	h, p, sdk, _ := nativeLightingFixture(t, `await finish({ok:true});`)
	x, err := h.chatExecutionOwner(t.Context(), "user-1", j.New("executionHost", p.id))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	for _, args := range []*j.Object{
		j.New("animation", j.New("type", "heartbeat"), "color", "ffffff"),
		j.New("animation", j.New("type", "heartbeat"), "action", "stop"),
		j.New("animation", j.New("type", "heartbeat"), "transition_ms", 100),
		j.New("animation", j.New("type", "heartbeat", "rate", -1)),
		j.New("action", "invalid"),
	} {
		job, err := profile.Dispatch(t.Context(), j.New("name", "control_lighting", "callId", uuid(), "args", args,
			"owner", j.New("userId", "user-1", "runId", uuid(), "profile", "playbooks", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
		if err != nil || job.Get("status") != "failed" {
			t.Fatal("ambiguous lighting input was accepted", err, string(j.Encode(job)))
		}
	}
	if len(sdk.Packets()) != 0 {
		t.Fatal("invalid input reached hardware")
	}
}

func TestImmediateLightingObservationDistinguishesDetachmentFromUserCancellation(t *testing.T) {
	for _, cause := range []error{conversations.ErrJobDetached, conversations.ErrJobShutdown, context.Canceled} {
		t.Run(cause.Error(), func(t *testing.T) {
			h, p, sdk, _ := nativeLightingFixture(t, `await finish({ok:true});`)
			x, err := h.chatExecutionOwner(t.Context(), "user-1", j.New("executionHost", p.id))
			if err != nil {
				t.Fatal(err)
			}
			owner := j.New("userId", "user-1", "runId", "original", "profile", "playbooks", "workspace", h.root)
			request := j.New("name", "led_set", "callId", "lighting", "args", j.New("color", "abcdef"), "owner", owner, "dependencies", []any{})
			selected, err := x.defaultToolContext(request)
			if err != nil {
				t.Fatal(err)
			}
			selected.Set("modelFacing", false)
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			e := &chatExposure{h: h, user: "user-1", ctx: ctx, toolContext: selected}
			release := sdk.PauseNext(t)
			defer release()
			returned := make(chan error, 1)
			go func() { _, err := e.dispatchRequest(x, request, selected, "", 0); returned <- err }()
			deadline := time.Now().Add(5 * time.Second)
			for len(sdk.Packets()) == 0 {
				select {
				case err := <-returned:
					t.Fatal("lighting invocation returned before hardware startup", err)
				default:
				}
				if time.Now().After(deadline) {
					t.Fatal("original lighting command did not reach the controlled SDK")
				}
				time.Sleep(time.Millisecond)
			}
			cancel(cause)
			if err := <-returned; !errors.Is(err, cause) {
				t.Fatal("observation lost its cancellation cause", err)
			}
			// The native invocation owns the still-blocked hardware startup.
			// Detachment must leave it running; a real user abort must stop it.
			if cause != context.Canceled {
				p.calls.mu.Lock()
				var physical *physicalCall
				for _, value := range p.calls.calls.Values() {
					call := value.(*physicalCall)
					if objectValue(call.input.Get("effect")).Get("kind") == "lighting" {
						physical = call
					}
				}
				p.calls.mu.Unlock()
				if physical == nil {
					t.Fatal("original native lighting handle was not retained")
				}
				select {
				case <-physical.ctx.Done():
					t.Fatal("observer detachment cancelled the original hardware command")
				case <-time.After(100 * time.Millisecond):
				}
				release()
			}
			for {
				next, err := x.toolContinuation(t.Context(), j.New("direct", true, "callId", "original:lighting", "name", "led_set", "owner", owner))
				if err != nil {
					t.Fatal(err)
				}
				if next.Get("completed") != nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("original lighting result did not settle")
				}
				time.Sleep(time.Millisecond)
			}
			release()
			if cause != context.Canceled && (len(sdk.Writes()) != 1 || sdk.Colors()[0] != "abcdef") {
				t.Fatal("observer detachment cancelled or repeated original hardware work", len(sdk.Writes()))
			}
			if cause == context.Canceled && len(sdk.Writes()) != 0 {
				t.Fatal("user cancellation allowed unaccepted hardware work")
			}
			if err := e.acknowledge("led_set", "lighting", owner); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestCustomizedLEDPlaybookKeepsAcceptedSDKFrameAndVMThroughCoreReplacementWithoutNode(t *testing.T) {
	for _, animated := range []bool{false, true} {
		t.Run(map[bool]string{false: "static", true: "heartbeat"}[animated], func(t *testing.T) { customizedLEDReplacement(t, animated) })
	}
}

func customizedLEDReplacement(t *testing.T, animated bool) {
	t.Helper()
	source, err := os.ReadFile("testdata/custom-leds.js")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir())
	h, p, sdk, book := nativeLightingFixture(t, string(source))
	if err := os.WriteFile(filepath.Join(book, "recipe.json"), j.Encode(j.New("heart_rate", j.New("resting_bpm", 90), "default_animation", j.New("type", "heartbeat", "colors", []any{"000000", "aaaaaa"}))), 0600); err != nil {
		t.Fatal(err)
	}
	// Exercise both the exact static frame and the customized recipe's live
	// heartbeat. Neither may be restarted when the original observer disappears.
	inputs := j.New("lighting", j.New("color", "aaaaaa", "target", "top"))
	kind := "set"
	if animated {
		inputs = j.New()
		kind = "animation"
	}
	var originalTimeline any
	held, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	var first atomic.Bool
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		value, err := p.Call(ctx, action, user, args)
		reply := objectValue(value)
		if action == "jobProvider" && reply.Get("status") == "done" && objectValue(reply.Get("value")).Get("kind") == kind && first.CompareAndSwap(false, true) {
			originalTimeline = objectValue(objectValue(objectValue(reply.Get("value")).Get("state")).Get("animation")).Get("started_at")
			close(held)
			select {
			case <-release:
			case <-ctx.Done():
			}
			return nil, errors.New("controlled loss after lighting acceptance")
		}
		return value, err
	}
	admitted := h.playbookApplication(t.Context(), j.New("domain", "playbook-application", "command", "start", "user", "user-1", "callId", "custom-leds-original", "request", j.New("playbookId", "native-queue", "runId", "custom-leds", "triggeringUserId", "user-1", "body", j.New("inputs", inputs))))
	if admitted.Has("error") {
		t.Fatal(string(j.Encode(admitted)))
	}
	select {
	case <-held:
	case <-time.After(10 * time.Second):
		t.Fatal("customized playbook did not reach original SDK acceptance", nativePlaybookPendingCalls(p))
	}
	if !animated && len(sdk.Writes()) != 1 {
		t.Fatal("original LED write was duplicated")
	}
	detached := make(chan struct{})
	go func() { h.Close(); close(detached) }()
	<-h.done.Done()
	unblock()
	<-detached
	replacement := New(h.root, h.appRoot, "user-1", p.Call)
	replacement.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara"}, nil })
	t.Cleanup(replacement.Close)
	unblock()
	if reply := replacement.playbookQueueCall(t.Context(), j.New("command", "start")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if item := waitManualWork(t, p, "custom-leds"); item.Get("status") != "done" {
		t.Fatal(string(j.Encode(item)))
	}
	output, err := p.runtime.Read("getPlaybookRunOutput", "custom-leds")
	expected := "current colors and playback state verified"
	if animated {
		expected = "LEDs: heartbeat at 90 per minute."
	}
	if err != nil || !strings.Contains(stringValue(objectValue(output).Get("output")), expected) {
		t.Fatal("useful LED result was lost", err, string(j.Encode(output)))
	}
	if animated {
		status, err := p.lighting.Call(t.Context(), "status", nil)
		if err != nil || originalTimeline == nil || objectValue(objectValue(status).Get("animation")).Get("started_at") != originalTimeline {
			t.Fatal("replacement restarted or lost the accepted heartbeat timeline", err, string(j.Encode(status)))
		}
		if _, err := p.lighting.Call(t.Context(), "stop", nil); err != nil {
			t.Fatal(err)
		}
		stopNativeQueue(t, replacement, p)
		return
	}
	if len(sdk.Writes()) != 1 {
		t.Fatal("Core replacement repeated a confirmed LED command")
	}
	colors := sdk.Colors()
	want := make([]string, 24)
	for i := range want {
		want[i] = "aaaaaa"
		if i >= 12 {
			want[i] = "000080"
		}
	}
	if !reflect.DeepEqual(colors, want) {
		t.Fatal("customized playbook changed the unaffected fan", colors)
	}
	stopNativeQueue(t, replacement, p)
}
