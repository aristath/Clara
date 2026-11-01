package auth

import (
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func prepare(t *testing.T, s *store, q *j.Object) *j.Object {
	t.Helper()
	s.plan = nil
	s.before = nil
	result, err := s.operation(q)
	if err != nil {
		t.Fatal(err)
	}
	if s.plan == nil {
		t.Fatal("expected write plan")
	}
	s.plan.Set("result", result)
	return s.plan
}
func TestLostReplyAndRestartDoNotRepeatMutation(t *testing.T) {
	s := newTestStore(t)
	plan := prepare(t, s, j.New("op", "registerDevice", "pubkey", "key", "label", "Phone", "user", "user-1"))
	if _, _, err := s.publish(plan); err != nil {
		t.Fatal(err)
	}
	first, err := os.ReadFile(s.path("paired-devices"))
	if err != nil {
		t.Fatal(err)
	}
	restarted := *s
	restarted.plan = nil
	for i := 0; i < 3; i++ {
		id, pending, err := restarted.publish(plan)
		if err != nil || pending || id != float64(1) {
			t.Fatalf("retry: %v %v %v", id, pending, err)
		}
	}
	after, _ := os.ReadFile(s.path("paired-devices"))
	if string(first) != string(after) {
		t.Fatal("retry changed credentials, ID or revision")
	}
	login := prepare(t, s, j.New("op", "login", "user", "user-1", "pin", "1111"))
	if _, _, err = s.publish(login); err != nil {
		t.Fatal(err)
	}
	if _, _, err = restarted.publish(login); err != nil {
		t.Fatal(err)
	}
	record, err := s.load("auth")
	if err != nil {
		t.Fatal(err)
	}
	if object(object(record.Get("attempts")).Get("user-1")).Get("failures") != float64(1) {
		t.Fatal("failed login counted twice")
	}
}
func TestPublicationFailuresKeepOldOrAppliedState(t *testing.T) {
	for _, phase := range []string{"before", "after"} {
		t.Run(phase, func(t *testing.T) {
			s := newTestStore(t)
			if _, err := execute(s, j.New("op", "registerDevice", "pubkey", "key", "label", "Phone", "user", "user-1")); err != nil {
				t.Fatal(err)
			}
			plan := prepare(t, s, j.New("op", "revokeDevice", "id", 1))
			old, _ := os.ReadFile(s.path("paired-devices"))
			s.write = func(path string, data []byte, exclusive bool) (bool, error) {
				return storage.AtomicWrite(path, data, func(from, to string) error {
					if phase == "before" {
						return errors.New("disk unavailable")
					}
					return storage.Rename(from, to)
				}, func(f *os.File) error {
					info, err := f.Stat()
					if err != nil {
						return err
					}
					if phase == "after" && info.IsDir() {
						return errors.New("directory flush unavailable")
					}
					return f.Sync()
				})
			}
			result, pending, err := s.publish(plan)
			if err == nil || pending != (phase == "after") {
				t.Fatalf("result %v pending %v err %v", result, pending, err)
			}
			visible, _ := os.ReadFile(s.path("paired-devices"))
			if phase == "before" && string(old) != string(visible) {
				t.Fatal("failed write changed state")
			}
			if phase == "after" {
				v, _ := j.Decode(visible)
				if object(object(v).Get("devices").([]any)[0]).Get("revoked") != float64(1) {
					t.Fatal("revocation not retained")
				}
			}
			s.write = storage.WriteFile
			if _, pending, err = s.publish(plan); err != nil || pending {
				t.Fatal(pending, err)
			}
			record, err := s.load("paired-devices")
			if err != nil {
				t.Fatal(err)
			}
			if object(record.Get("devices").([]any)[0]).Get("revoked") != float64(1) {
				t.Fatal("retry failed")
			}
		})
	}
}
func TestConflictingAndMissingRecordsCannotBeOverwritten(t *testing.T) {
	for _, mode := range []string{"external", "missing", "changed-before-stage"} {
		t.Run(mode, func(t *testing.T) {
			s := newTestStore(t)
			if _, err := execute(s, j.New("op", "secret")); err != nil {
				t.Fatal(err)
			}
			record, err := s.load("auth")
			if err != nil {
				t.Fatal(err)
			}
			var plan *j.Object
			if mode != "changed-before-stage" {
				plan = prepare(t, s, j.New("op", "login", "user", "user-1", "pin", "1111"))
			}
			if mode == "missing" {
				err = os.Remove(s.path("auth"))
			} else {
				external := record.Copy()
				external.Set("secret", strings.Repeat("x", 43))
				err = os.WriteFile(s.path("auth"), j.Encode(external), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			if mode == "changed-before-stage" {
				record.Set("revision", 1)
				if err = s.stage("auth", record); err != nil {
					t.Fatal(err)
				}
				plan = s.plan
			}
			if _, _, err = s.publish(plan); err == nil || (mode != "missing" && !strings.Contains(err.Error(), "state changed")) {
				t.Fatalf("unsafe publish: %v", err)
			}
		})
	}
}
func TestInitializationGuardRecoveryNeverReplacesSecret(t *testing.T) {
	s := newTestStore(t)
	s.write = func(path string, data []byte, exclusive bool) (bool, error) {
		if filepath.Base(path) == "security.initialized" {
			return false, errors.New("guard unavailable")
		}
		return storage.WriteFile(path, data, exclusive)
	}
	if _, err := s.load("auth"); err == nil {
		t.Fatal("expected initialization failure")
	}
	original, err := os.ReadFile(s.path("auth"))
	if err != nil {
		t.Fatal(err)
	}
	s.write = storage.WriteFile
	if _, err = s.load("auth"); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(s.path("auth"))
	if string(original) != string(after) {
		t.Fatal("guard repair rotated credentials")
	}
	for _, name := range []string{"auth", "paired-devices"} {
		if err = os.Remove(s.path(name)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = s.load("auth"); err == nil {
		t.Fatal("missing credentials regenerated")
	}
}
func TestInvalidRecordsRemainUnchanged(t *testing.T) {
	s := newTestStore(t)
	if _, err := execute(s, j.New("op", "secret")); err != nil {
		t.Fatal(err)
	}
	for _, data := range []string{"null", "[]", "{}", `{"revision":0,"secret":null,"secretUpdatedAt":1,"attemptsUpdatedAt":null,"attempts":{}}`} {
		if err := os.WriteFile(s.path("auth"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := s.load("auth"); err == nil {
			t.Fatalf("accepted %s", data)
		}
		after, _ := os.ReadFile(s.path("auth"))
		if string(after) != data {
			t.Fatal("modified invalid record")
		}
	}
}
func TestMissingProfilesCannotRestoreDefaultPIN(t *testing.T) {
	s := newTestStore(t)
	if _, err := execute(s, j.New("op", "updateProfile", "user", "user-1", "input", j.New("pin", "1234"))); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(s.path("users")); err != nil {
		t.Fatal(err)
	}
	restarted := *s
	if _, err := execute(&restarted, j.New("op", "login", "user", "user-1", "pin", "0000")); err == nil || !strings.Contains(err.Error(), "Profile state unavailable") {
		t.Fatalf("missing profile enabled fallback: %v", err)
	}
}
func TestUnicodeAndNumericBoundaries(t *testing.T) {
	for _, pair := range [][2]string{{"İx", "i-x"}, {"  A__B- ", "a__b"}, {"Key", "key"}, {"é", ""}} {
		if got := cleanUser(pair[0]); got != pair[1] {
			t.Fatalf("clean %q: %q", pair[0], got)
		}
	}
	for _, now := range []string{"NaN", "Infinity", "-Infinity"} {
		t.Run(now, func(t *testing.T) {
			s := newTestStore(t)
			result, err := execute(s, j.New("op", "login", "user", "user-1", "pin", "0000", "loginNow", now))
			if err != nil {
				t.Fatal(err)
			}
			if object(result).Get("ok") != true {
				t.Fatal(result)
			}
			if _, err = execute(s, j.New("op", "login", "user", "user-1", "pin", "1111", "loginNow", now)); err == nil {
				t.Fatal("non-finite attempt timestamp accepted")
			}
		})
	}
	s := newTestStore(t)
	record, err := s.load("paired-devices")
	if err != nil {
		t.Fatal(err)
	}
	record.Set("nextId", float64(9007199254740991))
	if err = os.WriteFile(s.path("paired-devices"), j.Encode(record), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = execute(s, j.New("op", "registerDevice", "pubkey", "key", "label", "Phone", "user", "user-1")); err == nil {
		t.Fatal("unsafe device ID allocation accepted")
	}
}
func TestProfilePublicationPreservesPermissionsAndAuthorizedSymlinks(t *testing.T) {
	s := newTestStore(t)
	if err := os.MkdirAll(s.Shared, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(s.Root, "profiles.json")
	original := `{"users":[{"id":"user-1","label":"John","pinHash":"keep-hash","pinSalt":"keep-salt"}]}`
	if err := os.WriteFile(target, []byte(original), 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, s.path("users")); err != nil {
		t.Fatal(err)
	}
	if _, err := execute(s, j.New("op", "updateProfile", "user", "user-1", "input", j.New("label", "Renamed"))); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(s.path("users"))
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("profile link replaced", err)
	}
	info, err = os.Stat(target)
	if err != nil || info.Mode().Perm() != 0640 {
		t.Fatal("profile permissions changed", err)
	}
	data, _ := os.ReadFile(target)
	if !strings.Contains(string(data), "Renamed") || !strings.Contains(string(data), "keep-hash") {
		t.Fatal("credentials or target lost")
	}
}
func TestPlansAreBoundToTheirOriginalRoot(t *testing.T) {
	s := newTestStore(t)
	plan := prepare(t, s, j.New("op", "login", "user", "user-1", "pin", "1111"))
	other := newTestStore(t)
	if _, _, err := other.publish(plan); err == nil || !errors.Is(err, errInvalidPlan) {
		t.Fatal("foreign-root plan accepted", err)
	}
	if _, err := os.Stat(other.Shared); !os.IsNotExist(err) {
		t.Fatal("foreign root was modified")
	}
}
func TestEquivalentFormattingDoesNotBlockRecovery(t *testing.T) {
	s := newTestStore(t)
	plan := prepare(t, s, j.New("op", "login", "user", "user-1", "pin", "1111"))
	if err := os.WriteFile(s.path("auth"), []byte(text(plan.Get("before"))+" \n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.publish(plan); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(s.path("auth"))
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(s.path("auth"), append(original, []byte(" \n")...), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.publish(plan); err != nil {
		t.Fatal(err)
	}
	current, _ := os.ReadFile(s.path("auth"))
	if string(current) != string(original)+" \n" {
		t.Fatal("confirmation rewrote the record")
	}
}
func TestInitializationRetainsFlushConfirmation(t *testing.T) {
	s := newTestStore(t)
	s.write = func(path string, data []byte, exclusive bool) (bool, error) {
		published, err := storage.WriteFile(path, data, exclusive)
		if err != nil {
			return published, err
		}
		return published, errors.New("directory flush unavailable")
	}
	if _, err := s.load("auth"); err != nil {
		t.Fatal(err)
	}
	if !s.Confirm || len(s.Warnings) == 0 {
		t.Fatal("initialization flush recovery was lost")
	}
	s.write = storage.WriteFile
	if _, err := s.operation(j.New("op", "confirm")); err != nil {
		t.Fatal(err)
	}
}
func TestMalformedRequestsDoNotInitializeRecords(t *testing.T) {
	s := newTestStore(t)
	for _, input := range []string{"null", "[]", "{}", "{bad"} {
		v, err := j.Decode(Handle([]byte(input)))
		if err != nil || object(object(object(v).Get("reply")).Get("value")).Get("error") == nil {
			t.Fatal("missing protocol error", string(Handle([]byte(input))), err)
		}
	}
	reply := Run(j.New("root", s.Root, "defaultUser", "user-1", "op", "unknown"))
	if reply.Get("error") == nil {
		t.Fatal("unknown operation accepted")
	}
	if _, err := os.Stat(s.Shared); !os.IsNotExist(err) {
		t.Fatal("unknown operation initialized credentials")
	}
}
func TestFirstInitializationCanRetryAnUnpublishedFailure(t *testing.T) {
	s := newTestStore(t)
	s.write = func(string, []byte, bool) (bool, error) { return false, errors.New("disk unavailable") }
	if _, err := s.load("auth"); err == nil {
		t.Fatal("expected failure")
	}
	s.write = storage.WriteFile
	if _, err := s.load("auth"); err != nil {
		t.Fatal("fresh initialization could not recover", err)
	}
}

func TestProfileGroupWriteSurvivesRestrictiveUmask(t *testing.T) {
	if os.Getenv("CLARA_AUTH_TEST_UMASK") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestProfileGroupWriteSurvivesRestrictiveUmask$")
		cmd.Env = append(os.Environ(), "CLARA_AUTH_TEST_UMASK=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, output)
		}
		return
	}
	syscall.Umask(0077)
	s := newTestStore(t)
	if err := os.MkdirAll(s.Shared, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.path("users"), []byte(`{"users":[{"id":"user-1","label":"John"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(s.path("users"), 0664); err != nil {
		t.Fatal(err)
	}
	if _, err := execute(s, j.New("op", "updateProfile", "user", "user-1", "input", j.New("label", "Renamed"))); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(s.path("users"))
	if err != nil || info.Mode().Perm() != 0664 {
		t.Fatal("existing profile mode changed", info, err)
	}
}
