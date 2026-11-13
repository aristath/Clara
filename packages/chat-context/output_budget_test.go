package chatcontext

import (
	"math"
	"testing"
)

func TestOutputReserveCapsAt32KAndRetainsSmallerBudgets(t *testing.T) {
	for _, test := range []struct {
		name      string
		window    any
		requested any
		want      float64
	}{
		{"default at 262K", 262144, nil, 32768},
		{"larger requested output", 262144, 64000, 32768},
		{"exact output cap", 262144, 32768, 32768},
		{"numeric string", "262144", "32000", 32000},
		{"integer window", int64(262144), "32000", 32000},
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

func TestOutputLimitAcceptsEquivalentValuesAndBoundsProviderOutput(t *testing.T) {
	for _, test := range []struct {
		input any
		want  float64
	}{
		{nil, 32768}, {64000, 32768}, {"64000", 32768}, {math.NaN(), 32768},
		{math.Inf(1), 32768}, {"unavailable", 32768}, {"2048.9", 2048},
		{int64(2048), 2048}, {uint64(2048), 2048}, {0, 1}, {-3, 1},
	} {
		if got := OutputLimit(test.input); got != test.want {
			t.Fatalf("output limit for %v = %v, want %v", test.input, got, test.want)
		}
	}
}
