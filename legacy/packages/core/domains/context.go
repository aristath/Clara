package domains

import j "github.com/aristath/go-storage/jsonvalue"

func contextNumber(value any) float64 {
	switch n := j.Number(value).(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case uint64:
		return float64(n)
	default:
		return 0
	}
}
