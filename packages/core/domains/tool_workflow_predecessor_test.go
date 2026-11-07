package domains

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func TestRawWorkflowResultsMatchActualTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/raw-workflow-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "fe7383c5efdd27c4988b5153f0ead46a65833f2f" {
		t.Fatal("Missing actual predecessor provenance")
	}
	for _, entry := range values(fixture.Get("cases")) {
		row := objectValue(entry)
		name := stringValue(row.Get("name"))
		accepted := j.New("result", j.New("ok", true, "data", j.New("workflow_id", "accepted-workflow")))
		actual := rawWorkflowResult(rawWorkflowResultMode(name, accepted), objectValue(row.Get("canonical")))
		if !j.DeepEqual(actual, row.Get("expected")) {
			t.Fatalf("%s got %s; actual TS predecessor %s", name, j.Encode(actual), j.Encode(row.Get("expected")))
		}
	}
}
