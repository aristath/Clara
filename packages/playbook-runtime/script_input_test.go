package playbooks

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestScriptInputMatchesActualTypeScriptCallback(t *testing.T) {
	data, err := os.ReadFile("testdata/script-input-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range array(object(value).Get("cases")) {
		sample := object(entry)
		t.Run(text(sample.Get("file")), func(t *testing.T) {
			before := string(j.Encode(sample))
			actual, err := scriptInput(sample.Get("file"), object(sample.Get("options")), object(sample.Get("facts")))
			if err != nil {
				t.Fatal(err)
			}
			if !j.DeepEqual(actual, sample.Get("expected")) {
				t.Fatalf("callback preparation changed: got %s want %s", j.Encode(actual), j.Encode(sample.Get("expected")))
			}
			if string(j.Encode(sample)) != before {
				t.Fatal("preparing a script mutated the shared environment or options")
			}
		})
	}
}

func TestScriptInputDoesNotTurnInvalidPathsIntoTheDefinitionDirectory(t *testing.T) {
	facts := j.New("playbookDir", "/definitions", "workDir", "/artifacts")
	for _, value := range []any{nil, float64(3), j.New()} {
		if prepared, err := scriptInput(value, nil, facts); err == nil || prepared != nil {
			t.Fatal("invalid script path became executable", prepared, err)
		}
	}
	if prepared, err := scriptInput("file.sh", j.New("cwd", float64(3)), facts); err == nil || prepared != nil {
		t.Fatal("invalid working directory became the definition directory", prepared, err)
	}
}
