package playbooks

import (
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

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
