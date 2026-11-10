package domains

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
)

// The allowance is a percentage of the trusted window, not of its remaining
// capacity after memory. Protected current work can exceed this history target.
func historyPercent(setting *j.Object) float64 {
	n := contextNumber(setting.Get("recentHistoryPercent"))
	if !setting.Has("recentHistoryPercent") || math.IsNaN(n) || math.IsInf(n, 0) || n < 0 || n > 100 {
		return 2.5
	}
	return n
}
