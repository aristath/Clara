package store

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
	config, err := filepath.Abs("../../../data/calendar.json")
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
			expected := scenario.Expected
			// Deliberate recovery improvement: an understood boolean spelling is normalized.
			if len(scenario.Requests) == 1 && object(scenario.Requests[0]["input"])["allDay"] == "yes" {
				expected = []any{Object{"value": Object{"id": float64(1), "title": "T", "description": "", "allDay": true, "duration": "PT0S", "metadata": Object{}, "recurrence": nil, "at": Object{"year": float64(2026), "month": float64(11), "day": float64(6), "hour": float64(9), "minute": float64(30), "timeZone": "Europe/Athens"}}}}
			}
			for i, want := range array(normalizeUUIDs(expected)) {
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
