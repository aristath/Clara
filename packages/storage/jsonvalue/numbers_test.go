package jsonvalue

import "testing"

func TestEquivalentRepresentations(t *testing.T) {
	for _, v := range []any{"3", " 3 ", "3.0", float64(3)} {
		if Number(v) != float64(3) {
			t.Fatalf("number spelling %v rejected", v)
		}
	}
	source := map[string]any{"id": "3", "metadata": map[string]any{"id": "3"}}
	normalized := NumberFields(source, "id")
	if source["id"] != "3" || normalized["id"] != float64(3) || normalized["metadata"].(map[string]any)["id"] != "3" {
		t.Fatal("normalization changed opaque input")
	}
	for _, v := range []any{"true", "yes", "1", float64(1)} {
		if Bool(v) != true {
			t.Fatalf("boolean spelling %v rejected", v)
		}
	}
	if Number("not a number") != "not a number" {
		t.Fatal("invented a value for unclear input")
	}
}
