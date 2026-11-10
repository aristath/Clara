package jsonvalue

import (
	"os"
	"testing"
)

func TestJSONDiagnosticsMatchIndependentNodePredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/json-errors-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := decoded.(*Object)
	cases := fixture.Get("cases").([]any)
	if fixture.Get("predecessor") != "7060c695f89bdbfe143c9f084e9a901a92f9f4a9" || fixture.Get("node") != "v24.22.2" || len(cases) != 117 {
		t.Fatal("JSON diagnostic capture provenance changed", len(cases))
	}
	for _, sample := range cases {
		entry := sample.(*Object)
		input := entry.Get("input").(string)
		want, _ := entry.Get("error").(string)
		t.Run(input, func(t *testing.T) {
			if actual := JSONSyntaxError(input); actual != want {
				t.Errorf("diagnostic changed\ngot  %q\nwant %q", actual, want)
			}
		})
	}
}
