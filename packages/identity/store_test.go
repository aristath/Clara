package identity

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	return &Store{UsersRoot: filepath.Join(t.TempDir(), "users"), User: "user-1", DefaultUser: "user-1", Now: 1720000000000}
}
func apply(t *testing.T, s *Store, q Request) *Revision {
	t.Helper()
	p, err := s.Prepare(q)
	if err != nil {
		t.Fatal(err)
	}
	r, _, err := s.Publish(p, false)
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func TestPreparedPublicationRecovery(t *testing.T) {
	for _, target := range []string{"soul", "user"} {
		t.Run(target, func(t *testing.T) {
			s := testStore(t)
			apply(t, s, Request{Action: "save", Target: target, Content: "original", Expected: float64(0)})
			apply(t, s, Request{Action: "save", Target: target, Content: "second", Expected: float64(1)})
			p, err := s.Prepare(Request{Action: "restore", Target: target, Version: "1", Expected: "2"})
			if err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			first, _, err := s.Publish(p, false)
			if err != nil {
				t.Fatal(err)
			}
			// An unrelated edit may complete before the old publication reply recovers.
			apply(t, s, Request{Action: "save", Target: target, Content: "newer", Expected: float64(3)})
			for range 2 {
				fresh := &Store{UsersRoot: s.UsersRoot, User: s.User, DefaultUser: s.DefaultUser, Now: s.Now + 100}
				var restored Plan
				if err := json.Unmarshal(data, &restored); err != nil {
					t.Fatal(err)
				}
				r, published, err := fresh.Publish(&restored, true)
				if err != nil || !published || !reflect.DeepEqual(r, first) {
					t.Fatalf("lost receipt: %+v %v %v", r, published, err)
				}
			}
			revisions, err := s.List(target, s.User)
			if err != nil || len(revisions) != 4 || revisions[0].Content != "newer" {
				t.Fatalf("replayed old revision over newer work: %+v %v", revisions, err)
			}
		})
	}
}
func TestCompetingPreparedEdits(t *testing.T) {
	s := testStore(t)
	apply(t, s, Request{Action: "save", Target: "soul", Content: "original", Expected: float64(0)})
	a, err := s.Prepare(Request{Action: "save", Target: "soul", Content: "one", Expected: float64(1)})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.Prepare(Request{Action: "save", Target: "soul", Content: "two", Expected: float64(1)})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Publish(a, false); err != nil {
		t.Fatal(err)
	}
	for _, recovering := range []bool{false, true} {
		_, _, err := s.Publish(b, recovering)
		var conflict *Error
		if !errors.As(err, &conflict) || conflict.Code != "IDENTITY_CONFLICT" {
			t.Fatal("competing writer was accepted:", err)
		}
	}
	if got := s.Get("soul", s.User); got != "one" {
		t.Fatal(got)
	}
}
func TestDamagedRevisionRecoveryPreservesNumbersAndPrivateVoice(t *testing.T) {
	s := testStore(t)
	apply(t, s, Request{Action: "save", Target: "soul", Content: "first", Expected: float64(0)})
	apply(t, s, Request{Action: "save", Target: "soul", Content: "second", Expected: float64(1)})
	dir, err := s.Directory("soul", s.User)
	if err != nil {
		t.Fatal(err)
	}
	bad := filepath.Join(soulPath(dir, 2), InnerCore)
	if err := os.WriteFile(bad, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Read("soul", s.User); err != nil || r.Version != 1 {
		t.Fatal(r, err)
	}
	if next, err := s.Next("soul", s.User); err != nil || next != 3 {
		t.Fatal(next, err)
	}
	r := apply(t, s, Request{Action: "save", Target: "soul", Content: "repair", Expected: "1"})
	if r.Version != 3 {
		t.Fatal(r)
	}
	data, err := os.ReadFile(bad)
	if err != nil || string(data) != "damaged" {
		t.Fatal(string(data), err)
	}
	s.User = "clara"
	r = apply(t, s, Request{Action: "save", Target: "soul", Content: "private", Expected: float64(3)})
	if r.SoulDefinition.Compose("chat") != "repair" || r.SoulDefinition.Compose("subconscious") != "private" {
		t.Fatal(r)
	}
}
func TestRevisionFilesPreserveHistoryAndRejectLinks(t *testing.T) {
	s := testStore(t)
	saved := apply(t, s, Request{Action: "save", Target: "user", Content: "original", Expected: 0})
	dir, err := s.Directory("user", s.User)
	if err != nil {
		t.Fatal(err)
	}
	overwrite := *saved
	overwrite.Content = "overwrite"
	if published, err := WriteRevision(dir, &overwrite); published || !errors.Is(err, os.ErrExist) {
		t.Fatalf("overwrote immutable revision: %v %v", published, err)
	}
	if current, err := ReadRevision(dir, 1); err != nil || !reflect.DeepEqual(current, saved) {
		t.Fatal(current, err)
	}
	if err := os.Symlink(revisionPath(dir, 1), revisionPath(dir, 2)); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRevision(dir, 2); err == nil || !strings.Contains(err.Error(), "regular files") {
		t.Fatal("revision symlink was readable", err)
	}

	apply(t, s, Request{Action: "save", Target: "soul", Content: "original", Expected: 0})
	dir, err = s.Directory("soul", s.User)
	if err != nil {
		t.Fatal(err)
	}
	folder := soulPath(dir, 1)
	if err := os.Remove(filepath.Join(folder, Core)); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(folder, "manifest.json"), filepath.Join(folder, Core)); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRevision(dir, 1); err == nil || !strings.Contains(err.Error(), "regular files") {
		t.Fatal("module symlink was readable", err)
	}
	manifest := `{"version":1,"updatedAt":1,"modules":{"../outside.md":{"sha256":"anything"}},"compositions":{}}`
	if err := os.WriteFile(filepath.Join(folder, "manifest.json"), []byte(manifest), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRevision(dir, 1); err == nil || !strings.Contains(err.Error(), "Invalid module name") {
		t.Fatal("manifest traversal was accepted", err)
	}
}

func TestDefinitionValidationOwnsItsCopy(t *testing.T) {
	original := CoreDefinition("original")
	validated, err := Validate(original)
	if err != nil || !reflect.DeepEqual(validated, original) {
		t.Fatal(validated, err)
	}
	validated.Modules[Core] = "edit"
	validated.Compositions["chat"][0] = "SOUL-OTHER.md"
	validated.Compositions["other"] = []string{Core}
	if original.Modules[Core] != "original" || original.Compositions["chat"][0] != Core || len(original.Compositions) != 3 {
		t.Fatal("validation retained caller-owned maps or slices", original)
	}
	// Native values and decoded pipe input retain the same rules and diagnostics.
	inputs := []*Definition{nil, {}, {Modules: map[string]string{}}, CoreDefinition("valid"), CoreDefinition("invalid")}
	inputs[4].Compositions["other"] = nil
	for _, edit := range []func(*Definition){
		func(d *Definition) { d.Modules["../outside.md"] = "outside" },
		func(d *Definition) { delete(d.Modules, Core) },
		func(d *Definition) { d.Compositions = nil },
		func(d *Definition) { delete(d.Compositions, "chat") },
		func(d *Definition) { d.Compositions["chat"] = nil },
		func(d *Definition) { d.Compositions["chat"] = []string{} },
		func(d *Definition) { d.Compositions["chat"] = []string{Core, Core} },
		func(d *Definition) { d.Compositions["chat"] = []string{Core, "SOUL-MISSING.md"} },
		func(d *Definition) { d.Compositions["chat"] = []string{Core, InnerCore} },
		func(d *Definition) { d.Compositions["autonomy"] = []string{Core} },
	} {
		input := CoreDefinition("invalid")
		edit(input)
		inputs = append(inputs, input)
	}
	for _, input := range inputs {
		data, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		var decoded any
		if err := json.Unmarshal(data, &decoded); err != nil {
			t.Fatal(err)
		}
		native, nativeErr := Validate(input)
		wire, wireErr := Validate(decoded)
		if !reflect.DeepEqual(native, wire) || fmt.Sprint(nativeErr) != fmt.Sprint(wireErr) {
			t.Fatalf("native and wire validation differ: %s: %v / %v", data, nativeErr, wireErr)
		}
	}
}

func TestCurrentHistorySkipsDamagedNumbersAndStopsAtReadableRevision(t *testing.T) {
	s := testStore(t)
	for n, text := range []string{"old", "readable", "latest"} {
		apply(t, s, Request{Action: "save", Target: "user", Content: text, Expected: n})
	}
	dir, err := s.Directory("user", s.User)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []int64{1, 3} {
		if err := os.WriteFile(revisionPath(dir, n), []byte("damaged"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s.Warnings = nil
	current, next, err := s.readCurrent("user", s.User)
	if err != nil || current == nil || current.Version != 2 || next != 4 || len(s.Warnings) != 1 {
		t.Fatalf("current history lost recovery or scanned older revisions: %+v %d %v %v", current, next, err, s.Warnings)
	}
}

func TestPreparedMutationWaitsForOriginalStorage(t *testing.T) {
	for _, target := range []string{"soul", "user"} {
		for _, completed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/completed=%t", target, completed), func(t *testing.T) {
				s := testStore(t)
				p, err := s.Prepare(Request{Action: "save", Target: target, Content: "retained", Expected: "0"})
				if err != nil {
					t.Fatal(err)
				}
				if completed {
					if _, _, err = s.Publish(p, false); err != nil {
						t.Fatal(err)
					}
				}
				data, err := json.Marshal(p)
				if err != nil {
					t.Fatal(err)
				}
				var retained Plan
				if err = json.Unmarshal(data, &retained); err != nil {
					t.Fatal(err)
				}
				original := s.UsersRoot + "-original"
				if err = os.Rename(s.UsersRoot, original); err != nil {
					t.Fatal(err)
				}
				// A replacement tree can even contain identical bytes. It is not the
				// original publication receipt and must not receive/reconcile this work.
				if err = os.MkdirAll(p.Directory, 0700); err != nil {
					t.Fatal(err)
				}
				if completed {
					if target == "soul" {
						_, err = WriteSoul(p.Directory, p.Revision)
					} else {
						_, err = WriteRevision(p.Directory, p.Revision)
					}
					if err != nil {
						t.Fatal(err)
					}
				}
				for _, recovering := range []bool{false, true} {
					r, published, err := s.Publish(&retained, recovering)
					var domain *Error
					if r != nil || published || !errors.As(err, &domain) || domain.Code != "IDENTITY_STORAGE_UNAVAILABLE" {
						t.Fatalf("replacement accepted: %+v %v %v", r, published, err)
					}
				}
				if !completed {
					entries, err := os.ReadDir(p.Directory)
					if err != nil || len(entries) != 0 {
						t.Fatalf("wrote to replacement: %v %v", entries, err)
					}
				}
				if err = os.RemoveAll(s.UsersRoot); err != nil {
					t.Fatal(err)
				}
				if err = os.Rename(original, s.UsersRoot); err != nil {
					t.Fatal(err)
				}
				r, published, err := s.Publish(&retained, true)
				if err != nil || !published || r.Content != "retained" {
					t.Fatal(r, published, err)
				}
				revisions, err := s.List(target, s.User)
				if err != nil || len(revisions) != 1 {
					t.Fatal(revisions, err)
				}
			})
		}
	}
}

func TestVersionInputIsNormalizedWithoutInventingZero(t *testing.T) {
	for _, invalid := range []any{nil, "not a version", "", true, "-1", "1.5"} {
		t.Run(fmt.Sprint(invalid), func(t *testing.T) {
			s := testStore(t)
			for _, action := range []string{"save", "save-definition"} {
				_, err := s.Prepare(Request{Action: action, Target: "user", Content: "kept", Definition: CoreDefinition("kept"), Expected: invalid})
				if err == nil || !strings.Contains(err.Error(), "Starting version") {
					t.Fatal("invented starting version:", invalid, err)
				}
			}
			if _, err := os.Stat(s.UsersRoot); !os.IsNotExist(err) {
				t.Fatal("invalid request changed storage", err)
			}
			_, err := s.Prepare(Request{Action: "restore", Target: "user", Version: invalid, Expected: "0"})
			if err == nil || !strings.Contains(err.Error(), "Revision version") {
				t.Fatal(err)
			}
		})
	}
	s := testStore(t)
	original := apply(t, s, Request{Action: "save", Target: "user", Content: "original", Expected: " 0 "})
	// An unchanged save still returns the existing revision before the stale
	// version check, preserving the established no-op behavior.
	p, err := s.Prepare(Request{Action: "save", Target: "user", Content: "original", Expected: "unclear"})
	if err != nil || !p.NoOp || !reflect.DeepEqual(p.Revision, original) {
		t.Fatal(p, err)
	}
	changed := apply(t, s, Request{Action: "save", Target: "user", Content: "changed", Expected: "1.0"})
	if changed.Version != 2 {
		t.Fatal(changed)
	}
}

func TestUnreadablePublicationStaysPending(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires permission checks")
	}
	for _, target := range []string{"user", "soul"} {
		t.Run(target, func(t *testing.T) {
			s := testStore(t)
			apply(t, s, Request{Action: "save", Target: target, Content: "original", Expected: 0})
			p, err := s.Prepare(Request{Action: "save", Target: target, Content: "completed", Expected: 1})
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err = s.Publish(p, false); err != nil {
				t.Fatal(err)
			}
			path := revisionPath(p.Directory, 2)
			if target == "soul" {
				path = filepath.Join(soulPath(p.Directory, 2), Core)
			}
			if err = os.Chmod(path, 0); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(path, 0600) })
			reply := Run(Request{Op: "publish", UsersRoot: s.UsersRoot, User: s.User, DefaultUser: s.DefaultUser, Plan: p, Recovering: true})
			if !reply.Retryable || reply.Code != "IDENTITY_STORAGE_UNAVAILABLE" {
				t.Fatalf("receipt became a conflict: %+v", reply)
			}
			if err = os.Chmod(path, 0600); err != nil {
				t.Fatal(err)
			}
			r, published, err := s.Publish(p, true)
			if err != nil || !published || r.Version != 2 {
				t.Fatal(r, published, err)
			}
		})
	}
}

func TestPrivateCoreNoOpUsesItsOwnContentAndStartingVersion(t *testing.T) {
	s := testStore(t)
	apply(t, s, Request{Action: "save", Target: "soul", Content: "front", Expected: 0})
	s.User = "clara"
	apply(t, s, Request{Action: "save", Target: "soul", Content: "private", Expected: 1})
	p, err := s.Prepare(Request{Action: "save", Target: "soul", Content: "private", Expected: 2})
	if err != nil || !p.NoOp || p.Revision.Version != 2 || p.Revision.Content != "front" {
		t.Fatal(p, err)
	}
	if _, err = s.Prepare(Request{Action: "save", Target: "soul", Content: "private", Expected: 1}); err == nil {
		t.Fatal("stale private no-op accepted")
	}
	r := apply(t, s, Request{Action: "save", Target: "soul", Content: "private", Expected: 2, Force: true})
	if r.Version != 3 || r.Content != "front" || r.SoulDefinition.Compose("subconscious") != "private" {
		t.Fatal(r)
	}
}

func TestLongModuleNamesAndPermanentPathErrors(t *testing.T) {
	s := testStore(t)
	d := CoreDefinition("original")
	name := "SOUL-" + strings.Repeat("A", 230) + ".md"
	d.Modules[name] = "long module"
	d.Compositions["chat"] = append(d.Compositions["chat"], name)
	saved := apply(t, s, Request{Action: "save-definition", Definition: d, Expected: 0})
	if saved.SoulDefinition.Modules[name] != "long module" {
		t.Fatal("long module lost", saved)
	}
	bad := "SOUL-" + strings.Repeat("B", 300) + ".md"
	d.Modules[bad] = "retained draft"
	p, err := s.Prepare(Request{Action: "save-definition", Definition: d, Expected: 1})
	if err != nil {
		t.Fatal(err)
	}
	reply := Run(Request{Op: "publish", UsersRoot: s.UsersRoot, User: s.User, DefaultUser: s.DefaultUser, Plan: p})
	if reply.Code != "IDENTITY_INPUT" || reply.Retryable || reply.Published || reply.Errno == nil || *reply.Errno != -int(syscall.ENAMETOOLONG) {
		t.Fatalf("permanent error was not actionable: %+v", reply)
	}
	if revisions, err := s.List("soul", s.User); err != nil || len(revisions) != 1 {
		t.Fatal(revisions, err)
	}
	apply(t, s, Request{Action: "save", Target: "user", Content: "next edit", Expected: 0})
	// The same classification also applies before a plan can be created.
	for _, root := range []string{filepath.Join(s.UsersRoot, strings.Repeat("c", 300)), filepath.Join(s.UsersRoot, "invalid\x00path")} {
		reply = Run(Request{Op: "prepare", UsersRoot: root, User: s.User, DefaultUser: s.DefaultUser, Action: "save", Target: "user", Content: "draft", Expected: 0})
		if reply.Code != "IDENTITY_INPUT" || reply.Retryable || reply.Published {
			t.Fatalf("permanent preparation error retried: %+v", reply)
		}
	}
}
