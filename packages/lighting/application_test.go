package lighting

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aristath/go-lighting/lightingtest"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func applicationFixture(t *testing.T, initial ...[]string) (*Application, *lightingtest.SDK, string) {
	t.Helper()
	sdk := lightingtest.NewSDK(t, initial...)
	directory := t.TempDir()
	a := NewApplication(context.Background(), directory, sdk.Address)
	t.Cleanup(a.Shutdown)
	return a, sdk, directory
}
func applicationCall(t *testing.T, a *Application, method string, value any) any {
	t.Helper()
	result, err := a.Call(t.Context(), method, value)
	if err != nil {
		t.Fatal(method, err)
	}
	return result
}
func awaitLighting(t *testing.T, ready func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ready() {
		if time.Now().After(deadline) {
			t.Fatal("controlled lighting condition did not settle")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
func repeatingProgram() *j.Object {
	return j.New("name", "loop", "description", "Test", "repeat", 0, "steps", []any{j.New("colors", []any{"ff0000"}, "hold_ms", 200), j.New("colors", []any{"0000ff"}, "fade_ms", 200, "hold_ms", 200)})
}

func TestApplicationUsesOriginalFragmentedSDKAndPreservesOtherFan(t *testing.T) {
	a, sdk, _ := applicationFixture(t)
	applicationCall(t, a, "set", j.New("color", "00ff00", "target", "top"))
	awaitLighting(t, func() bool { return object(applicationCall(t, a, "status", nil)).Get("playing") == false })
	for i, color := range sdk.Colors() {
		want := "00ff00"
		if i >= 12 {
			want = "000080"
		}
		if color != want {
			t.Fatal("unaffected fan or selected colors changed", sdk.Colors())
		}
	}
	writes := len(sdk.Writes())
	if object(applicationCall(t, a, "status", nil)).Get("connected") != true || len(sdk.Writes()) != writes {
		t.Fatal("status wrote a physical frame")
	}
	for _, packet := range sdk.Packets() {
		if packet.ID == 1000 || packet.ID == 1100 || packet.ID == 1051 {
			if packet.Device != 1 {
				t.Fatal("unrelated hardware was addressed")
			}
		}
		if packet.ID == 1051 && binary.LittleEndian.Uint32(packet.Body[4:]) != 1 {
			t.Fatal("wrong fan header")
		}
	}
}

func TestApplicationConfiguresEmptyHeaderAndCompletesTransitions(t *testing.T) {
	a, sdk, _ := applicationFixture(t, []string{})
	applicationCall(t, a, "set", j.New("colors", []any{"ff0000", "0000ff"}))
	colors := sdk.Colors()
	if len(colors) != 24 || colors[0] != "ff0000" || colors[12] != "0000ff" {
		t.Fatal(colors)
	}
	configured := false
	for _, packet := range sdk.Packets() {
		if packet.ID == 1000 {
			configured = true
			if packet.Device != 1 || binary.LittleEndian.Uint32(packet.Body) != 1 {
				t.Fatal("wrong empty header configured")
			}
		}
	}
	if !configured {
		t.Fatal("empty fan header was not configured")
	}
	if object(applicationCall(t, a, "set", j.New("color", "ffffff", "transition_ms", 200))).Get("playing") != true {
		t.Fatal("transition did not continue independently")
	}
	awaitLighting(t, func() bool { return object(applicationCall(t, a, "status", nil)).Get("playing") == false })
	if len(sdk.Writes()) <= 2 {
		t.Fatal("transition did not render intermediate frames")
	}
	for _, color := range sdk.Colors() {
		if color != "ffffff" {
			t.Fatal("final transition frame changed")
		}
	}
}

func TestApplicationValidationAndReplacementPreserveAcceptedPlayback(t *testing.T) {
	a, sdk, _ := applicationFixture(t)
	applicationCall(t, a, "playNamed", j.New("steps", repeatingProgram().Get("steps"), "repeat", 0))
	if _, err := a.Call(t.Context(), "set", j.New("color", "bad")); err == nil || !strings.Contains(err.Error(), "Colors") {
		t.Fatal("invalid color accepted", err)
	}
	if object(applicationCall(t, a, "status", nil)).Get("playing") != true {
		t.Fatal("invalid input replaced accepted playback")
	}
	applicationCall(t, a, "set", j.New("color", "123456"))
	awaitLighting(t, func() bool { return object(applicationCall(t, a, "status", nil)).Get("playing") == false })
	count := len(sdk.Writes())
	time.Sleep(150 * time.Millisecond)
	if len(sdk.Writes()) != count {
		t.Fatal("superseded animation wrote another frame")
	}
	for _, color := range sdk.Colors() {
		if color != "123456" {
			t.Fatal("replacement color changed")
		}
	}
}

func TestApplicationStopAndShutdownCancelBlockedStartupWithoutBlockingLibrary(t *testing.T) {
	for _, shutdown := range []bool{false, true} {
		t.Run(map[bool]string{false: "stop", true: "shutdown"}[shutdown], func(t *testing.T) {
			a, sdk, _ := applicationFixture(t)
			sdk.SetHeld(true)
			started := make(chan error, 1)
			go func() { _, err := a.Call(t.Context(), "set", j.New("color", "ffffff")); started <- err }()
			awaitLighting(t, func() bool { return len(sdk.Packets()) > 0 })
			if len(array(object(applicationCall(t, a, "list", nil)).Get("animations"))) != 5 {
				t.Fatal("blocked SDK hid the library")
			}
			if shutdown {
				a.Shutdown()
			} else {
				applicationCall(t, a, "stop", nil)
			}
			if err := <-started; err == nil {
				t.Fatal("stopped startup revived")
			}
			if len(sdk.Writes()) != 0 {
				t.Fatal("cancelled startup wrote hardware")
			}
			sdk.SetHeld(false)
			if shutdown {
				if _, err := a.Call(t.Context(), "set", j.New("color", "ffffff")); err == nil || !strings.Contains(err.Error(), "shutting down") {
					t.Fatal("shutdown permitted a later write", err)
				}
			} else {
				applicationCall(t, a, "set", j.New("color", "abcdef"))
				if sdk.Colors()[0] != "abcdef" {
					t.Fatal("healthy command did not recover")
				}
			}
		})
	}
}

func TestApplicationReadOnlyStatusCannotBlockAWriteAndCancellationKeepsItsScope(t *testing.T) {
	a, sdk, _ := applicationFixture(t)
	sdk.SetHeld(true)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	finished := make(chan error, 1)
	go func() { _, err := a.Call(ctx, "control", j.New("action", "status")); finished <- err }()
	awaitLighting(t, func() bool { return len(sdk.Packets()) > 0 })
	sdk.SetHeld(false)
	applicationCall(t, a, "set", j.New("color", "abcdef"))
	cancel()
	if err := <-finished; err == nil {
		t.Fatal("cancelled status waiter reported success")
	}
	if sdk.Colors()[0] != "abcdef" {
		t.Fatal("read-only status blocked a later write")
	}
	active, abort := context.WithCancel(t.Context())
	if _, err := a.Call(active, "playNamed", j.New("steps", repeatingProgram().Get("steps"), "repeat", 0)); err != nil {
		t.Fatal(err)
	}
	abort()
	if object(applicationCall(t, a, "status", nil)).Get("playing") != true {
		t.Fatal("initiator cancellation undid accepted playback")
	}
	applicationCall(t, a, "stop", nil)
	held, count := sdk.Colors(), len(sdk.Writes())
	time.Sleep(100 * time.Millisecond)
	if !reflect.DeepEqual(held, sdk.Colors()) || len(sdk.Writes()) != count {
		t.Fatal("stop did not hold the last frame")
	}
}

func TestApplicationSDKFailuresKeepLibraryAndRecoveryUsable(t *testing.T) {
	a, sdk, _ := applicationFixture(t)
	sdk.SetBadPacket(true)
	if _, err := a.Call(t.Context(), "set", j.New("color", "ffffff")); err == nil || !strings.Contains(err.Error(), "Invalid OpenRGB packet") {
		t.Fatal(err)
	}
	if object(applicationCall(t, a, "get", "aurora")).Get("name") != "aurora" {
		t.Fatal("SDK error hid the saved-program library")
	}
	sdk.SetBadPacket(false)
	sdk.SetRejectReadback(true)
	if _, err := a.Call(t.Context(), "set", j.New("color", "ffffff")); err == nil || !strings.Contains(err.Error(), "readback") {
		t.Fatal("startup readback mismatch accepted", err)
	}
	if !strings.Contains(text(object(applicationCall(t, a, "status", nil)).Get("last_error")), "readback") {
		t.Fatal("startup error was lost")
	}
	sdk.SetRejectReadback(false)
	applicationCall(t, a, "playNamed", j.New("steps", repeatingProgram().Get("steps"), "repeat", 0))
	sdk.SetFailWrite(true)
	awaitLighting(t, func() bool { return object(applicationCall(t, a, "status", nil)).Get("playing") == false })
	if object(applicationCall(t, a, "status", nil)).Get("last_error") == nil {
		t.Fatal("later SDK error was lost")
	}
	sdk.SetFailWrite(false)
	applicationCall(t, a, "set", j.New("color", "112233"))
	if sdk.Colors()[0] != "112233" {
		t.Fatal("SDK repair did not resume healthy work")
	}
}

func TestApplicationSaveRetainsPreparedBytesAndPositiveLibraryGuards(t *testing.T) {
	a, sdk, directory := applicationFixture(t)
	attempts := 0
	a.library.write = func(path string, data []byte, replay bool) (bool, error) {
		attempts++
		published, err := storage.WriteFile(path, data, replay)
		if attempts == 1 && err == nil {
			return published, errors.New("controlled lost durability confirmation")
		}
		return published, err
	}
	saved := applicationCall(t, a, "save", repeatingProgram())
	data, err := os.ReadFile(filepath.Join(directory, "loop.json"))
	if err != nil || !bytes.Equal(data, append(j.Pretty(saved), '\n')) || attempts != 1 {
		t.Fatal("accepted saved program changed on retry", err, attempts, string(data), string(j.Encode(saved)))
	}
	if len(sdk.Packets()) != 0 {
		t.Fatal("saving connected to hardware")
	}
	if err := os.WriteFile(filepath.Join(directory, "heartbeat.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	listed := object(applicationCall(t, a, "list", nil))
	if len(array(listed.Get("diagnostics"))) != 1 {
		t.Fatal("damaged override was hidden")
	}
	if _, err := a.Call(t.Context(), "get", "heartbeat"); err == nil || !strings.Contains(err.Error(), "repair") {
		t.Fatal("damaged override became a builtin", err)
	}
	if object(applicationCall(t, a, "get", "aurora")).Get("source") != "builtin" {
		t.Fatal("unrelated builtin was lost")
	}
	if err := os.Rename(directory, directory+".held"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Call(t.Context(), "list", nil); err == nil {
		t.Fatal("replacement became a new empty library")
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory+".held", directory); err != nil {
		t.Fatal(err)
	}
	if object(applicationCall(t, a, "get", "loop")).Get("name") != "loop" {
		t.Fatal("original library did not recover")
	}
}

func TestApplicationOrdersValidatedStopWithoutCancellingLaterCommands(t *testing.T) {
	a, sdk, _ := applicationFixture(t)
	release := sdk.PauseNext(t)
	defer release()
	finished := make(chan error, 3)
	go func() { _, err := a.Call(t.Context(), "set", j.New("color", "112233")); finished <- err }()
	awaitLighting(t, func() bool { return len(sdk.Packets()) > 0 })
	go func() { _, err := a.Call(t.Context(), "control", j.New("action", "stop")); finished <- err }()
	awaitLighting(t, func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.order == 2 })
	go func() { _, err := a.Call(t.Context(), "set", j.New("color", "abcdef")); finished <- err }()
	awaitLighting(t, func() bool { a.mu.Lock(); defer a.mu.Unlock(); return a.order == 3 })
	release()
	for range 3 {
		if err := <-finished; err != nil {
			t.Fatal("validated stop cancelled a later command", err)
		}
	}
	if len(sdk.Writes()) != 2 || sdk.Colors()[0] != "abcdef" {
		t.Fatal("physical commands overtook their validated invocation order", sdk.Writes())
	}
}

func TestApplicationPhysicalWriterIsExclusiveAcrossOverlappingOwners(t *testing.T) {
	a, sdk, directory := applicationFixture(t)
	applicationCall(t, a, "playNamed", j.New("steps", repeatingProgram().Get("steps"), "repeat", 0))
	other := NewApplication(t.Context(), directory, sdk.Address)
	t.Cleanup(other.Shutdown)
	finished := make(chan error, 1)
	go func() { _, err := other.Call(t.Context(), "set", j.New("color", "fedcba")); finished <- err }()
	awaitLighting(t, func() bool { other.mu.Lock(); defer other.mu.Unlock(); return other.order == 1 })
	if len(array(object(applicationCall(t, other, "list", nil)).Get("animations"))) != 5 {
		t.Fatal("waiting for the physical owner blocked library reads")
	}
	a.Shutdown()
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	count := len(sdk.Writes())
	time.Sleep(100 * time.Millisecond)
	if sdk.Colors()[0] != "fedcba" || len(sdk.Writes()) != count {
		t.Fatal("previous renderer overwrote its replacement")
	}
}

func TestApplicationPublicationRetryCannotRecreateANewlyObservedMissingFile(t *testing.T) {
	a, _, directory := applicationFixture(t)
	published := make(chan []byte, 1)
	a.library.write = func(path string, data []byte, replay bool) (bool, error) {
		applied, err := storage.WriteFile(path, data, replay)
		if applied && err == nil {
			published <- append([]byte{}, data...)
			return true, errors.New("controlled lost publication confirmation")
		}
		return applied, err
	}
	finished := make(chan error, 1)
	go func() { _, err := a.Call(t.Context(), "save", repeatingProgram()); finished <- err }()
	data := <-published
	path := filepath.Join(directory, "loop.json")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	listed := object(applicationCall(t, a, "list", nil))
	if len(array(listed.Get("diagnostics"))) != 1 {
		t.Fatal("missing accepted save was not retained as a repair diagnostic")
	}
	// Observe an actual retry against the missing record before restoring it.
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("publication retry recreated a missing observed file", err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-finished; err != nil {
		t.Fatal("restored accepted publication did not recover", err)
	}
}
