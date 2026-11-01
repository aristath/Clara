package jsonvalue

import (
	"math"
	"testing"
)

func TestDeepEqualityAndOrderedPretty(t *testing.T) {
	a := New("b", 2, "a", []any{"<\u2028", true})
	b := New("a", []any{"<\u2028", true}, "b", 2)
	if !DeepEqual(a, b) {
		t.Fatal("object order changed equality")
	}
	if DeepEqual(float64(0), math.Copysign(0, -1)) || !DeepEqual(math.NaN(), math.NaN()) || DeepEqual([]any{float64(1)}, []any{"1"}) {
		t.Fatal("scalar equality differs")
	}
	text := string(Pretty(a))
	if text != "{\n  \"b\": 2,\n  \"a\": [\n    \"<\u2028\",\n    true\n  ]\n}" {
		t.Fatalf("%q", text)
	}
}
