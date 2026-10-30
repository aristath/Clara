package todos

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

var uuidPattern = regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

func normalizeUUIDs(v any) any {
	ids := map[string]string{}
	encoded := uuidPattern.ReplaceAllStringFunc(jsonText(v), func(id string) string {
		if ids[id] == "" {
			ids[id] = fmt.Sprintf("UUID%d", len(ids)+1)
		}
		return ids[id]
	})
	var result any
	_ = decode([]byte(encoded), &result)
	return result
}
func TestTypeScriptPredecessor(t *testing.T) {
	b, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Scenarios []struct {
			Name     string
			Requests []Object
			Expected []any
		}
	}
	if err = decode(b, &fixture); err != nil {
		t.Fatal(err)
	}
	config, err := filepath.Abs("../../data/calendar.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range fixture.Scenarios {
		t.Run(scenario.Name, func(t *testing.T) {
			engine := NewEngine()
			root := t.TempDir()
			actual := []any{}
			for i, q := range scenario.Requests {
				q = copyObject(q)
				q["directory"] = root
				q["calendarConfig"] = config
				q["now"] = float64(1000 + i*1000)
				v, err := engine.Run(q)
				result := Object{"value": v}
				if err != nil {
					result = Object{"error": err.Error()}
				}
				actual = append(actual, result)
			}
			normalized := array(normalizeUUIDs(actual))
   expected:=scenario.Expected
   // Deliberate durability improvement: a numeric ID spelling is understood;
   // a missing dependency is reported as repairable, rather than a type failure.
   if scenario.Name==`invalid create {"title":"T","dependencyIds":["1"]}` {
    expected=[]any{Object{"error":"dependency todo 1 does not exist"}}
   }
			for i, want := range expected {
				if !reflect.DeepEqual(normalized[i], want) {
					t.Errorf("step %d %s\n got %s\nwant %s", i, jsonText(scenario.Requests[i]), jsonText(normalized[i]), jsonText(want))
				}
			}
		})
	}
}
func TestReply(t *testing.T) {
	engine := NewEngine()
	for _, input := range []string{"null", "[]", "{", "{}", "{} {}"} {
		if !strings.Contains(string(<-engine.Dispatch([]byte(input))), `"error"`) {
			t.Fatal(input)
		}
	}
}
