package store

import (
	"strings"
	"testing"
)

func TestReply(t *testing.T) {
	engine := NewEngine()
	for _, input := range []string{"null", "[]", "{", "{}", "{} {}"} {
		if !strings.Contains(string(<-engine.Dispatch([]byte(input))), `"error"`) {
			t.Fatal(input)
		}
	}
}
