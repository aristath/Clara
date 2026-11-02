package response

import (
	"bytes"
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
func (g *Guard) Extent(period float64) int {
	if !finite(period) || period <= 0 || float64(len(g.buffer)) < period {
		return 0
	}
	p := int(period)
	if p == 0 {
		return 0
	}
	unit := g.buffer[len(g.buffer)-p:]
	count := 0
	for (count+1)*p <= len(g.buffer) {
		start := len(g.buffer) - (count+1)*p
		if !bytes.Equal(g.buffer[start:start+p], unit) {
			break
		}
		count++
	}
	return count
}
func GuardClock(interval float64, previous any, now float64, hasText bool) *Object {
	if !hasText {
		return New("scan", false, "next", previous)
	}
	if interval <= 0 {
		return New("scan", true, "next", now+interval)
	}
	if previous == nil {
		return New("scan", false, "next", now+interval)
	}
	scan := now >= num(previous)
	next := previous
	if scan {
		next = now + interval
	}
	return New("scan", scan, "next", next)
}
