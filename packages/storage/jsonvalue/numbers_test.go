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

func TestIntegerStringMatchesJavaScriptIntegerInputs(t *testing.T) {
	for _, raw := range []string{"3", "+3", "03", "3e0", "\ufeff3 ", "0x3", "0b11", "0o3"} {
		if IntegerString(raw) != float64(3) {
			t.Fatal("integer spelling rejected", raw)
		}
	}
	for _, raw := range []string{"3_0", "0x3p0", "3.1", "Infinity", "9007199254740992", "0x10000000000000000", "broken"} {
		if IntegerString(raw) != raw {
			t.Fatal("unsupported integer rewritten", raw)
		}
	}
	if IntegerString(" ") != float64(0) {
		t.Fatal("empty JavaScript Number spelling changed")
	}
}
