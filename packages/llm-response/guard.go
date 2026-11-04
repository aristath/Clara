package response

import (
	"golang.org/x/text/encoding/unicode"
	"math"
)

func GuardConfig(input *Object) *Object {
	out := New()
	for _, field := range []struct {
		name              string
		fallback, minimum float64
	}{{"windowBytes", 256 * 1024, 1}, {"repeats", 30, 2}, {"checkIntervalMs", 5000, 0}} {
		n := field.fallback
		if input.Has(field.name) {
			n = num(input.Get(field.name))
			if !finite(n) || n >= float64(math.MaxInt) {
				n = field.fallback
			}
		}
		out.Set(field.name, math.Max(field.minimum, math.Floor(n)))
	}
	return out
}

type Guard struct {
	config *Object
	buffer []byte
}

func (g *Guard) Scan() any {
	buffer := g.buffer
	n, k := len(buffer), num(g.config.Get("repeats"))
	if !finite(k) || k < 2 || float64(n) < k {
		return nil
	}
	z := make([]int, n)
	left, right := 0, 0
	for i := 1; i < n; i++ {
		if i < right {
			z[i] = min(z[i-left], right-i)
		}
		for i+z[i] < n && buffer[n-1-z[i]] == buffer[n-1-i-z[i]] {
			z[i]++
		}
		if i+z[i] > right {
			left, right = i, i+z[i]
		}
	}
	for period := 1; period <= int(float64(n)/k); period++ {
		if float64(z[period]) >= (k-1)*float64(period) {
			start := len(g.buffer) - period
			end := len(g.buffer)
			if period > 160 {
				end = start + 160
			}
			snippet, _ := unicode.UTF8.NewDecoder().String(string(g.buffer[start:end]))
			return New("period", period, "repeats", k, "snippet", snippet)
		}
	}
	return nil
}
func finite(n float64) bool { return !math.IsNaN(n) && !math.IsInf(n, 0) }
