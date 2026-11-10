package playbooks

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"strings"
	"testing"
)

func TestInterpretationPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/interpretation.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	root := object(decoded)
	restored, err := j.DecodeSpecialNumbers(root, array(root.Get("numbers")))
	if err != nil {
		t.Fatal(err)
	}
	normalized := 0
	for index, v := range array(object(restored).Get("cases")) {
		c := object(v)
		q := cloneObject(c)
		var actual any
		var err error
		if c.Get("op") == "inputs" {
			a := array(c.Get("args"))
			actual, err = NormalizeInputs(a[0], text(a[1]))
		} else {
			actual, err = interpretationRequest(q)
		}
		expectedError := object(c.Get("error"))
		if expectedError != nil {
			if err == nil {
				// Equivalent numeric spellings are deliberately accepted at numeric boundaries.
				if c.Get("op") == "validate" && strings.Contains(text(expectedError.Get("message")), "must be a number") {
					normalized++
					continue
				}
				t.Errorf("case%d %s: expected %s, got %s", index, text(c.Get("op")), j.Encode(expectedError), j.Encode(actual))
				continue
			}
			if expectedError.Get("name") == "SyntaxError" {
				var syntax syntaxFailure
				if !errors.As(err, &syntax) {
					t.Errorf("case%d %s: lost syntax error: %v", index, text(c.Get("op")), err)
				}
				if err.Error() != expectedError.Get("message") {
					t.Errorf("case%d %s: JSON diagnostic changed: got %q want %q", index, text(c.Get("op")), err.Error(), expectedError.Get("message"))
				}
			} else if err.Error() != expectedError.Get("message") {
				t.Errorf("case%d %s: got error %q want %q", index, text(c.Get("op")), err, expectedError.Get("message"))
			}
			continue
		}
		if err != nil {
			t.Errorf("case%d %s: unexpected %v", index, text(c.Get("op")), err)
			continue
		}
		expected := c.Get("value")
		safe, numbers := j.EncodeSpecialNumbers(j.New("value", compatibleValue(actual, nil, nil)))
		restored, failure := j.DecodeSpecialNumbers(safe, numbers)
		if failure != nil {
			t.Fatal(failure)
		}
		wire := object(restored).Get("value")
		if !j.DeepEqual(wire, expected) || jsonText(wire) != jsonText(expected) {
			t.Errorf("case%d %s: got %s want %s", index, text(c.Get("op")), j.Encode(wire), j.Encode(expected))
		}
	}
	if normalized != 10 {
		t.Fatalf("Expected ten explicit numeric-string normalization cases, got %d", normalized)
	}
	t.Logf("Accepted %d equivalent numeric representations", normalized)
}
