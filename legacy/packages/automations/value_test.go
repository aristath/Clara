package automations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestTextLengthPreservesUTF16Boundaries(t *testing.T) {
	high := string(j.AppendRune(nil, 0xd83e))
	low := string(j.AppendRune(nil, 0xddc0))
	for _, row := range []struct {
		text   string
		length int
	}{
		{"", 0}, {"Basil", 5}, {"Αθήνα", 5}, {"a\u0301", 2},
		{"🧀", 2}, {"A🧀B", 4}, {"🇬🇷", 4}, {high, 1}, {low, 1}, {high + low, 2},
	} {
		if got := utf16len(row.text); got != row.length {
			t.Fatalf("%s: got %d, want %d UTF-16 units", j.Encode(row.text), got, row.length)
		}
		if got := cut(row.text, row.length); got != row.text {
			t.Fatalf("text changed at its exact boundary: %s", j.Encode(row.text))
		}
	}
	if got := cut("A🧀B", 2); got != "A"+high {
		t.Fatalf("surrogate boundary changed: %s", j.Encode(got))
	}
	if got := cut("A🧀B", 3); got != "A🧀" {
		t.Fatalf("supplementary character boundary changed: %s", j.Encode(got))
	}
}
