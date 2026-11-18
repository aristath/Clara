package instructions

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func fixtureStore(t *testing.T) (*Store, func(string, string)) {
	t.Helper()
	root := t.TempDir()
	return New(filepath.Join(root, "data"), filepath.Join(root, "overlay")), func(path, text string) {
		t.Helper()
		path = filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0640); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDiscoveryCachesOnlyPathsAndMutationsInvalidateBothLists(t *testing.T) {
	s, write := fixtureStore(t)
	write("data/agents/a.md", "old")
	write("data/skills/a/SKILL.md", "old")
	if _, err := s.ListAgents(1000); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListSkills(false, 1000); err != nil {
		t.Fatal(err)
	}
	write("data/agents/b.md", "new")
	write("data/skills/b/SKILL.md", "new")
	write("overlay/skills/a/SKILL.md", "overlay")
	write("data/skills/a/SKILL.md", "fresh core body")
	list, err := s.ListSkills(false, 5999)
	if err != nil || len(list) != 1 || list[0]["content"] != "fresh core body" {
		t.Fatalf("%+v %v", list, err)
	}
	records, err := s.ListSkills(true, 5999)
	if err != nil || len(records) != 2 || records[0]["content"] != "overlay" {
		t.Fatalf("%+v %v", records, err)
	}
	// Uncached management listings must not replace the runtime discovery cache.
	list, err = s.ListSkills(false, 5999)
	if err != nil || len(list) != 1 || list[0]["source"] != "core" {
		t.Fatalf("%+v %v", list, err)
	}
	list, err = s.ListSkills(false, 6000)
	if err != nil || len(list) != 2 || list[0]["source"] != "overlay" {
		t.Fatalf("%+v %v", list, err)
	}
	if _, _, err := s.SaveSkill("c", map[string]any{"name": "C", "description": "", "content": "third"}); err != nil {
		t.Fatal(err)
	}
	agents, err := s.ListAgents(1001)
	if err != nil || len(agents) != 2 {
		t.Fatalf("%+v %v", agents, err)
	}
}

func TestFailedDiscoveryIsNotCachedAndUnavailableOverlayIsNotEmpty(t *testing.T) {
	s, write := fixtureStore(t)
	write("data/skills/core/SKILL.md", "core")
	write("overlay/skills", "not a directory")
	if _, err := s.ListSkills(false, 1000); err == nil {
		t.Fatal("unavailable overlay was ignored")
	}
	if err := os.Remove(filepath.Join(s.OverlayRoot, "skills")); err != nil {
		t.Fatal(err)
	}
	write("overlay/skills/core/SKILL.md", "override")
	list, err := s.ListSkills(false, 1001)
	if err != nil || len(list) != 1 || list[0]["content"] != "override" {
		t.Fatalf("%+v %v", list, err)
	}
}

func TestStringsRoundTripAndCoreSnapshotsRemainIndependent(t *testing.T) {
	s, write := fixtureStore(t)
	write("data/skills/core/SKILL.md", "---\nname: Core\ndisabled: true\n---\ncore")
	list, err := s.ListSkills(true, 0)
	if err != nil || list[0]["disabled"] != false || list[0]["coreSnapshot"].(map[string]any)["disabled"] != true {
		t.Fatalf("%+v %v", list, err)
	}
	for _, value := range []string{"", "true", "false", "42", "-0", "\"quoted\"", "'quoted'", "a: b"} {
		input := map[string]any{"name": value, "description": value, "content": " body\r\n", "disabled": false}
		saved, _, err := s.SaveSkill("roundtrip", input)
		name := value
		if name == "" {
			name = "roundtrip"
		}
		if err != nil || saved["name"] != name || saved["description"] != value || saved["content"] != "\nbody\n" {
			t.Fatalf("%q: %+v %v", value, saved, err)
		}
	}
}

func TestNestedDiscoveryAndDirectSymlinkLoading(t *testing.T) {
	s, write := fixtureStore(t)
	write("data/skills/nested/child/SKILL.md", "child")
	write("data/skills/odd/prefixSKILL.md", "suffix")
	if err := os.MkdirAll(filepath.Join(s.OverlayRoot, "skills", "alias"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(s.CoreRoot, "skills", "nested", "child", "SKILL.md"), filepath.Join(s.OverlayRoot, "skills", "alias", "SKILL.md")); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListSkills(false, 0)
	if err != nil || len(list) != 2 {
		t.Fatalf("%+v %v", list, err)
	}
	skill, err := s.LoadSkill("alias")
	if err != nil || skill["id"] != "alias" || skill["content"] != "child" {
		t.Fatalf("%+v %v", skill, err)
	}
	records, err := s.ListSkills(true, 0)
	if err != nil || len(records) != 0 {
		t.Fatalf("nested-only records should be absent: %+v %v", records, err)
	}
}

func TestResolutionRetainsDeclaredOrderAndDuplicateSkills(t *testing.T) {
	s, write := fixtureStore(t)
	write("data/agents/a.md", "---\nskills:\n  - yes\n  - missing\n  - no\n  - yes\n---\nbase")
	write("data/skills/yes/SKILL.md", "yes")
	write("data/skills/no/SKILL.md", "---\ndisabled: true\n---\nno")
	agent, err := s.ResolveAgent("a", true)
	if err != nil || !reflect.DeepEqual(agent["skills"], []string{"yes", "missing", "no", "yes"}) || len(agent["skillBlocks"].([]map[string]any)) != 2 {
		t.Fatalf("%+v %v", agent, err)
	}
	agent, err = s.ResolveAgent("a", false)
	if err != nil || len(agent["skills"].([]string)) != 0 || len(agent["skillBlocks"].([]map[string]any)) != 0 {
		t.Fatalf("%+v %v", agent, err)
	}
	write("data/agents/infinity.md", "---\ntemperature: "+strings.Repeat("9", 400)+"\n---\nbase")
	if agent, err = s.ResolveAgent("infinity", false); err != nil || agent["temperature"] != "Infinity" {
		t.Fatalf("%+v %v", agent, err)
	}
}

func TestRetainedWritesKeepTheOriginalSymlinkRoot(t *testing.T) {
	s, write := fixtureStore(t)
	write("data/skills/core/SKILL.md", "core")
	write("overlay/skills/local/SKILL.md", "local")
	alias := filepath.Join(filepath.Dir(s.CoreRoot), "alias")
	other := t.TempDir()
	if err := os.Symlink(s.OverlayRoot, alias); err != nil {
		t.Fatal(err)
	}
	q := Request{CoreRoot: s.CoreRoot, OverlayRoot: alias, Op: "prepare-write"}
	prepared := Run(q)
	if prepared.Error != "" {
		t.Fatal(prepared.Error)
	}
	q.Storage = prepared.Result.([]storageRoot)
	q.Op, q.ID, q.Input = "save-skill", "local", map[string]any{"name": "Local", "description": "", "content": "retained"}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, alias); err != nil {
		t.Fatal(err)
	}
	if reply := Run(q); !reply.Retryable || reply.Error == "" {
		t.Fatalf("unexpected success: %+v", reply)
	}
	if entries, err := os.ReadDir(other); err != nil || len(entries) != 0 {
		t.Fatalf("replacement was written: %v %v", entries, err)
	}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(s.OverlayRoot, alias); err != nil {
		t.Fatal(err)
	}
	if reply := Run(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
}
