package settings

import (
	"errors"
	"fmt"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func testStore(t *testing.T) *store {
	t.Helper()
	root := t.TempDir()
	return &store{DevicePath: filepath.Join(root, "shared/settings.json"), UserPath: filepath.Join(root, "users/user-1/settings.json"), Workspace: filepath.Join(root, "users/user-1"), Microphones: 2, states: map[string]*recordState{}, before: map[string]any{}, write: storage.WriteFile}
}
func prepare(t *testing.T, s *store, op string, value any) *j.Object {
	t.Helper()
	s.plan = nil
	s.before = map[string]any{}
	_, err := evaluate(func() any { return s.operation(j.New("op", op, "value", value)) })
	if err != nil {
		t.Fatal(err)
	}
	if s.plan == nil {
		t.Fatal("missing plan")
	}
	return s.plan
}
func publishOK(t *testing.T, s *store, p *j.Object) any {
	t.Helper()
	result, _, err := s.publish(p)
	if err != nil {
		t.Fatal(err)
	}
	return result
}
func saveDevice(t *testing.T, s *store, value any) {
	t.Helper()
	publishOK(t, s, prepare(t, s, "save-device", value))
}
func TestMemoryEngineSelectionSurvivesUnrelatedSaveAndReopen(t *testing.T) {
	for _, engine := range []string{"songya", "legacy"} {
		s := testStore(t)
		publishOK(t, s, prepare(t, s, "write-device", j.New("memoryEngine", engine, "mcpServers", []any{})))
		saveDevice(t, s, j.New("contextSize", 12345))
		fresh := &store{DevicePath: s.DevicePath, UserPath: s.UserPath, Workspace: s.Workspace, Microphones: 2, states: map[string]*recordState{}, before: map[string]any{}, write: storage.WriteFile}
		if got := deviceFrom(object(fresh.load("device"))).Get("memoryEngine"); got != engine {
			t.Fatalf("%s changed after save/reopen: %v", engine, got)
		}
	}
}
func TestUnknownFieldsAndExplicitRetirement(t *testing.T) {
	s := testStore(t)
	raw := j.New("llmApiKey", "synthetic", "future", j.New("enabled", false, "count", 0), "memoryStore", j.New("futureMemory", 7, "revisionPrompt", "retained", "splittingPrompt", "retired"), "mcpServers", []any{j.New("name", "server", "command", "old", "futureMetadata", "keep")})
	publishOK(t, s, prepare(t, s, "write-device", raw))
	saveDevice(t, s, j.New("llmApiKey", "synthetic", "mcpServers", []any{j.New("name", "server", "command", "new")}))
	value, err := evaluate(func() any { return s.load("device") })
	if err != nil {
		t.Fatal(err)
	}
	record := object(value)
	if object(record.Get("future")).Get("enabled") != false || object(record.Get("future")).Get("count") != float64(0) {
		t.Fatal("unknown data lost")
	}
	memory := object(record.Get("memoryStore"))
	if memory.Get("futureMemory") != float64(7) || memory.Get("revisionPrompt") != "retained" || memory.Has("splittingPrompt") {
		t.Fatal("unknown/retired memory fields mishandled")
	}
	server := object(array(record.Get("mcpServers"))[0])
	if server.Get("futureMetadata") != "keep" || server.Get("command") != "new" {
		t.Fatal("server metadata lost")
	}
	if _, err = evaluate(func() any { return deviceFrom(record) }); err != nil {
		t.Fatal(err)
	}
}
func TestPublicationFailureAndReplay(t *testing.T) {
	for _, phase := range []string{"before", "after"} {
		t.Run(phase, func(t *testing.T) {
			s := testStore(t)
			saveDevice(t, s, j.New("defaultModel", "old"))
			p := prepare(t, s, "save-device", j.New("defaultModel", "new"))
			original, _ := os.ReadFile(s.DevicePath)
			s.write = func(path string, data []byte, exclusive bool) (bool, error) {
				return storage.AtomicWrite(path, data, func(from, to string) error {
					if phase == "before" {
						return errors.New("publication unavailable")
					}
					return storage.Rename(from, to)
				}, func(f *os.File) error {
					info, err := f.Stat()
					if err != nil {
						return err
					}
					if phase == "after" && info.IsDir() {
						return errors.New("flush unavailable")
					}
					return f.Sync()
				})
			}
			_, applied, err := s.publish(p)
			if err == nil || applied != (phase == "after") {
				t.Fatal(applied, err)
			}
			data, _ := os.ReadFile(s.DevicePath)
			if phase == "before" && string(data) != string(original) {
				t.Fatal("unpublished save changed bytes")
			}
			if phase == "after" && !strings.Contains(string(data), `"defaultModel": "new"`) {
				t.Fatal("published outcome lost")
			}
			s.write = storage.WriteFile
			publishOK(t, s, p)
			visible, _ := os.ReadFile(s.DevicePath)
			restarted := *s
			publishOK(t, &restarted, p)
			after, _ := os.ReadFile(s.DevicePath)
			if string(after) != string(visible) {
				t.Fatal("retry repeated visible effects")
			}
		})
	}
}
func TestCompetingEditsAndUnavailableRecords(t *testing.T) {
	s := testStore(t)
	saveDevice(t, s, j.New("defaultModel", "old"))
	p := prepare(t, s, "save-device", j.New("defaultModel", "pending"))
	external := `{"defaultModel":"external","llmApiKey":"untouched"}`
	if err := os.WriteFile(s.DevicePath, []byte(external), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.publish(p); !errors.Is(err, errConflict) {
		t.Fatal("overwrote competing update", err)
	}
	data, _ := os.ReadFile(s.DevicePath)
	if string(data) != external {
		t.Fatal("external configuration overwritten")
	}
	if err := os.Remove(s.DevicePath); err != nil {
		t.Fatal(err)
	}
	if _, err := evaluate(func() any { return s.load("device") }); err == nil {
		t.Fatal("known missing record became defaults")
	}
	if _, _, err := s.publish(p); err == nil {
		t.Fatal("missing expected record was recreated")
	}
	// An explicit canonical record replacement can repair the saved configuration.
	publishOK(t, s, prepare(t, s, "write-device", j.New("defaultModel", "restored")))
}
func TestDirectoryOutagesAndReplacementTrees(t *testing.T) {
	s := testStore(t)
	saveDevice(t, s, j.New("defaultModel", "old"))
	p := prepare(t, s, "save-device", j.New("defaultModel", "pending"))
	directory := filepath.Dir(s.DevicePath)
	original := directory + "-original"
	if err := os.Rename(directory, original); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.publish(p); err == nil {
		t.Fatal("missing tree accepted")
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.publish(p); err == nil {
		t.Fatal("replacement tree accepted")
	}
	files, _ := os.ReadDir(directory)
	if len(files) != 0 {
		t.Fatal("replacement tree modified")
	}
	if err := os.Remove(directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(original, directory); err != nil {
		t.Fatal(err)
	}
	publishOK(t, s, p)
}
func TestMalformedReadsDoNotModifyCredentials(t *testing.T) {
	s := testStore(t)
	saveDevice(t, s, j.New("llmApiKey", "retained"))
	for _, bad := range []string{`{"llmApiKey":null}`, `{"memoryStore":{"embeddingApiKey":null}}`, `{"llmApiKey":"NEVER_LOG_THIS_SECRET",bad`} {
		if err := os.WriteFile(s.DevicePath, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := evaluate(func() any { return s.load("device") })
		if err == nil || strings.Contains(err.Error(), "NEVER_LOG_THIS_SECRET") {
			t.Fatal("invalid record accepted or leaked", err)
		}
		data, _ := os.ReadFile(s.DevicePath)
		if string(data) != bad {
			t.Fatal("damaged record rewritten")
		}
	}
}
func TestProfileIsolationAndIndependentRecords(t *testing.T) {
	s := testStore(t)
	saveDevice(t, s, j.New("contextSize", 4096))
	publishOK(t, s, prepare(t, s, "save-user", j.New("workspace", "/workspace/user-1")))
	other := *s
	other.UserPath = filepath.Join(filepath.Dir(filepath.Dir(s.UserPath)), "user-2/settings.json")
	other.Workspace = "/workspace/user-2"
	other.states = map[string]*recordState{}
	other.before = map[string]any{}
	publishOK(t, &other, prepare(t, &other, "save-user", j.New("workspace", "/workspace/user-2")))
	a := object(s.load("user"))
	b := object(other.load("user"))
	if a.Get("workspace") == b.Get("workspace") {
		t.Fatal("profile preferences crossed owners")
	}
	if _, _, err := other.publish(prepare(t, s, "save-user", j.New("workspace", "/new"))); err == nil {
		t.Fatal("foreign profile plan accepted")
	}
	if err := os.WriteFile(s.DevicePath, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := evaluate(func() any { return s.load("user") }); err != nil {
		t.Fatal("device corruption blocked healthy preferences", err)
	}
}
func TestProfileModeAndAuthorizedLinks(t *testing.T) {
	if os.Getenv("CLARA_SETTINGS_TEST_UMASK") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestProfileModeAndAuthorizedLinks$")
		cmd.Env = append(os.Environ(), "CLARA_SETTINGS_TEST_UMASK=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return
	}
	syscall.Umask(0077)
	s := testStore(t)
	target := filepath.Join(t.TempDir(), "preferences.json")
	if err := os.WriteFile(target, []byte(`{"workspace":"/old","future":false}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(target, 0664); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(s.UserPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, s.UserPath); err != nil {
		t.Fatal(err)
	}
	publishOK(t, s, prepare(t, s, "save-user", j.New("workspace", "/new")))
	info, err := os.Stat(target)
	if err != nil || info.Mode().Perm() != 0664 {
		t.Fatal("existing mode changed", err)
	}
	link, _ := os.Lstat(s.UserPath)
	if link.Mode()&os.ModeSymlink == 0 {
		t.Fatal("authorized symlink replaced")
	}
	value := object(decode(mustRead(t, target)))
	if value.Get("future") != false || value.Get("workspace") != "/new" {
		t.Fatal("preference data lost")
	}
}
func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, e := os.ReadFile(path)
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func TestEditorKeepsVoiceRoutingAndUsesHardwareEdits(t *testing.T) {
	s := testStore(t)
	saveDevice(t, s, j.New("wakeWord", j.New("enabled", true, "userId", "user-1", "sessionId", "11111111-2222-3333-4444-555555555555", "mode", "always-on")))
	input := cloneObject(defaults)
	input.Set("wakeWord", j.New("enabled", false, "phrase", "Computer", "sessionId", "", "threshold", 0.4, "mode", "wake"))
	result := object(publishOK(t, s, prepare(t, s, "save-editor", input)))
	wake := object(object(result.Get("saved")).Get("wakeWord"))
	if wake.Get("enabled") != true || wake.Get("userId") != "user-1" || wake.Get("mode") != "always-on" || wake.Get("phrase") != "Computer" || wake.Get("threshold") != 0.4 {
		t.Fatal("editor rewrote routing or lost hardware edits")
	}
}
func TestMasterControlAndStaleEditorIsolation(t *testing.T) {
	s := testStore(t)
	publishOK(t, s, prepare(t, s, "write-device", j.New("future", false, "memoryStore", j.New("splittingPrompt", "legacy"))))
	publishOK(t, s, prepare(t, s, "set-subconscious", false))
	current := object(s.load("device"))
	if current.Get("subconsciousEnabled") != false || !object(current.Get("memoryStore")).Has("splittingPrompt") {
		t.Fatal("control changed unrelated configuration")
	}
	stale := cloneObject(defaults)
	stale.Set("subconsciousEnabled", true)
	publishOK(t, s, prepare(t, s, "save-editor", stale))
	if deviceFrom(object(s.load("device"))).Get("subconsciousEnabled") != false {
		t.Fatal("stale general settings form re-enabled private work")
	}
	publishOK(t, s, prepare(t, s, "set-subconscious", true))
	if deviceFrom(object(s.load("device"))).Get("subconsciousEnabled") != true {
		t.Fatal("explicit control did not enable private work")
	}
}
func TestPreferenceSpecialFileCannotBlockOtherRecords(t *testing.T) {
	s := testStore(t)
	if err := os.MkdirAll(filepath.Dir(s.UserPath), 0700); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(s.UserPath, 0600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := evaluate(func() any { return s.load("user") }); done <- err }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("special file accepted as preferences")
		}
	case <-time.After(time.Second):
		t.Fatal("preference FIFO blocked the settings owner")
	}
	if _, err := evaluate(func() any { return s.operation(j.New("op", "load-device")) }); err != nil {
		t.Fatal("unrelated configuration became unavailable", err)
	}
}

func TestJavaScriptNumericNormalizationEdges(t *testing.T) {
	for _, value := range []string{"0x+1", "0x-1", "0b+1", "0o-1"} {
		_, err := checked(func() any {
			return validateDevice(j.New("mcpServers", []any{}, "llmBaseUrl", "", "llmApiKey", "", "defaultModel", "", "memoryStore", j.New("organizationNeighbors", value)), 1)
		})
		if err == nil {
			t.Errorf("JavaScript rejects numeric spelling %q", value)
		}
	}
	value := float64(4503599627370497)
	got := validateDevice(j.New("mcpServers", []any{}, "llmBaseUrl", "", "llmApiKey", "", "defaultModel", "", "memoryStore", j.New("organizationNeighbors", value)), 1)
	if object(got.Get("memoryStore")).Get("organizationNeighbors") != value {
		t.Fatal("rounding changed an already integral number")
	}
}

func TestConcurrentPublicationThroughAliasesPreservesFirstWriter(t *testing.T) {
	s := testStore(t)
	publishOK(t, s, prepare(t, s, "save-user", j.New("workspace", "/original")))
	queries := []*j.Object{}
	for i := 0; i < 12; i++ {
		alias := filepath.Join(filepath.Dir(s.UserPath), fmt.Sprintf("alias-%d.json", i))
		if err := os.Symlink(s.UserPath, alias); err != nil {
			t.Fatal(err)
		}
		other := &store{UserPath: alias, Workspace: s.Workspace, states: map[string]*recordState{}, before: map[string]any{}}
		plan := prepare(t, other, "save-user", j.New("workspace", fmt.Sprintf("/new-%d", i)))
		queries = append(queries, j.New("op", "publish", "userPath", alias, "plan", plan))
	}
	start := make(chan struct{})
	replies := make(chan *j.Object, len(queries))
	for _, q := range queries {
		go func() { <-start; replies <- Run(q) }()
	}
	close(start)
	successful := 0
	for range queries {
		reply := <-replies
		if !reply.Has("error") {
			successful++
		} else if reply.Get("error") != errConflict.Error() {
			t.Fatalf("unexpected publication error: %v", reply.Get("error"))
		}
	}
	if successful != 1 {
		t.Fatalf("concurrent aliases published %d competing updates", successful)
	}
}
