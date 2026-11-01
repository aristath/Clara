package instructions

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

func TestFrontmatterPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/frontmatter.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []struct {
		Text     string `json:"text"`
		Expected any    `json:"expected"`
	}
	if err := json.Unmarshal(data, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range fixtures {
		meta, body := ParseFrontmatter(fixture.Text)
		encoded, err := json.Marshal(map[string]any{"meta": meta, "body": body})
		if err != nil {
			t.Fatal(err)
		}
		var actual any
		if err := json.Unmarshal(encoded, &actual); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(actual, fixture.Expected) {
			t.Fatalf("%q: got %s, expected %+v", fixture.Text, encoded, fixture.Expected)
		}
	}
}
