package chatcontext

import (
	"math"
	"testing"
)

func TestOutputReserveCapsAt32KAndRetainsSmallerBudgets(t *testing.T) {
	for _, test := range []struct {
		name      string
		window    float64
		requested any
		want      float64
	}{
		{"default at 262K", 262144, nil, 32768},
		{"larger requested output", 262144, 64000, 32768},
		{"exact output cap", 262144, 32768, 32768},
		{"numeric string", 262144, "32000", 32000},
		{"invalid number recovers", 262144, math.NaN(), 32768},
		{"smaller explicit budget", 262144, 2048, 2048},
		{"small context remains bounded", 4096, nil, 1024},
		{"minimum budget remains", 4096, -1, 256},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := Reserve(test.window, test.requested); got != test.want {
				t.Fatalf("output reserve = %v, want %v", got, test.want)
			}
		})
	}
}

func TestWireOutputBudgetCapsAndRecoversEquivalentValues(t *testing.T) {
	for _, requested := range []any{nil, 64000, "64000", math.NaN()} {
		input := New("contextWindow", 262144, "maxTokens", requested, "messages", []any{}, "tools", []any{})
		for _, op := range []string{"completion-budget", "budget-model-request"} {
			args := []any{input}
			if op == "budget-model-request" {
				args = []any{New("messages", []any{}, "tools", []any{}), input}
			}
			reply := Run(New("op", op, "args", args))
			if got := reply.Get("result"); got != float64(32768) {
				t.Fatalf("%s with %v = %v, want 32768", op, requested, got)
			}
		}
	}
}
