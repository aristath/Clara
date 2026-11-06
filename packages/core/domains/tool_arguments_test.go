package domains

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolArgumentsMatchCapturedTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/tool-normalization.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for i, value := range value.([]any) {
		fixture := value.(*j.Object)
		args, schema := fixture.Get("args"), fixture.Get("schema")
		before := string(j.Encode(args))
		result := normalizeToolArguments(args, schema)
		if !toolValueEqual(result, fixture.Get("expected")) {
			t.Errorf("case %d: schema=%s args=%s got=%s want=%s", i, j.Encode(schema), before, j.Encode(result), j.Encode(fixture.Get("expected")))
		}
		if string(j.Encode(args)) != before {
			t.Errorf("case %d mutated caller arguments", i)
		}
	}
}
