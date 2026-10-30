package playbooks

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/aristath/go-storage/records"
)

func mutation(op string) bool {
	return includes(op, "enqueueWorkItem", "claimNextWorkItem", "markWorkItemRunning", "finishWorkItem", "createPlaybookRun", "updatePlaybookRun", "upsertPlaybookRunStep", "appendPlaybookRunEvent", "recoverInterruptedWorkItems")
}
func testFiles(t *testing.T, root string) *Files {
	t.Helper()
	f := newFiles(root, func() {})
	t.Cleanup(func() { _ = f.close() })
	return f
}
func invoke(f *Files, op string, args []any) (any, error) {
	fn := func() (any, error) { return f.call(op, args, 0) }
	if mutation(op) {
		return f.atomic(uuid(), fn)
	}
	return fn()
}
func TestPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for index, scenario := range array(value) {
		t.Run(string(rune('A'+index)), func(t *testing.T) {
			dir := t.TempDir()
			f := testFiles(t, dir)
			row := object(scenario)
			for n, entry := range array(row.Get("steps")) {
				step := object(entry)
				op := text(step.Get("op"))
				var actual any
				var err error
				switch op {
				case "transaction":
					actual, err = f.atomic(uuid(), func() (any, error) {
						out := []any{}
						for _, v := range array(step.Get("commands")) {
							command := array(v)
							value, e := invoke(f, text(command[0]), command[1:])
							if e != nil {
								return nil, e
							}
							out = append(out, value)
						}
						return out, nil
					})
				case "reopen":
					err = f.close()
					if err == nil {
						f = testFiles(t, dir)
						err = f.ensure()
					}
				default:
					actual, err = invoke(f, op, array(step.Get("args")))
				}
				result := j.New("value", actual)
				if err != nil {
					result = j.New("error", err.Error())
				}
				if string(j.Encode(result)) != string(j.Encode(step.Get("result"))) {
					t.Fatalf("step %d %s\n got %s\nwant %s", n, op, j.Encode(result), j.Encode(step.Get("result")))
				}
			}
			got := j.New()
			err = filepath.WalkDir(dir, func(path string, entry os.DirEntry, e error) error {
				if e != nil {
					return e
				}
				if entry.IsDir() || !strings.HasSuffix(path, ".json") || entry.Name() == "writer.json" {
					return nil
				}
				record, e := records.Read(path)
				if e != nil {
					return e
				}
				relative, e := filepath.Rel(dir, path)
				if e != nil {
					return e
				}
				got.Set(filepath.ToSlash(relative), record)
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			expected := object(row.Get("records"))
			for _, path := range expected.Keys() {
				if string(j.Encode(got.Get(path))) != string(j.Encode(expected.Get(path))) {
					t.Errorf("stored %s\n got %s\nwant %s", path, j.Encode(got.Get(path)), j.Encode(expected.Get(path)))
				}
			}
			if len(got.Keys()) != len(expected.Keys()) {
				t.Fatalf("inventory differs: %v vs %v", got.Keys(), expected.Keys())
			}
		})
	}
}
