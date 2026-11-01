package jsonvalue

import (
	"math"
	"testing"
)

func TestSpecialNumberWireRoundtrip(t *testing.T) {
	input := New("nested", []any{math.NaN(), math.Inf(1), math.Inf(-1), math.Copysign(0, -1)}, "literal", New("value", "Infinity", "path", []any{}, "__proto__", "NaN"))
	safe, numbers := EncodeSpecialNumbers(input)
	wire, err := Decode(Encode(New("value", safe, "numbers", numbers)))
	if err != nil {
		t.Fatal(err)
	}
	envelope := wire.(*Object)
	restored, err := DecodeSpecialNumbers(envelope.Get("value"), envelope.Get("numbers").([]any))
	if err != nil {
		t.Fatal(err)
	}
	out := restored.(*Object)
	a := out.Get("nested").([]any)
	if !math.IsNaN(a[0].(float64)) || !math.IsInf(a[1].(float64), 1) || !math.IsInf(a[2].(float64), -1) || !math.Signbit(a[3].(float64)) {
		t.Fatal("numeric semantics erased")
	}
	if out.Get("literal").(*Object).Get("__proto__") != "NaN" {
		t.Fatal("ordinary data interpreted as marker")
	}
	if !math.IsNaN(input.Get("nested").([]any)[0].(float64)) {
		t.Fatal("caller value changed")
	}
}
func TestInvalidSpecialNumberMetadata(t *testing.T) {
	for _, m := range []any{New("path", []any{"missing"}, "value", "NaN"), New("path", []any{"a", float64(-1)}, "value", "Infinity"), New("path", []any{"a"}, "value", "123"), New("path", "a", "value", "NaN")} {
		if _, err := DecodeSpecialNumbers(New("a", []any{}), []any{m}); err == nil {
			t.Fatal("accepted invalid metadata")
		}
	}
}
