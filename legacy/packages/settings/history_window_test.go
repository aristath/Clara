package settings

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"testing"
)

func TestHistoryPercentageIsSharedFractionalAndPreservedByOtherSaves(t *testing.T) {
	s := testStore(t)
	if got := deviceFrom(j.New()).Get("recentHistoryPercent"); got != 2.5 {
		t.Fatal("default", got)
	}
	for _, value := range []float64{2.5, 0, 100, 0.125} {
		saveDevice(t, s, j.New("recentHistoryPercent", value))
		saveDevice(t, s, j.New("contextSize", 200000))
		got := deviceFrom(object(s.load("device"))).Get("recentHistoryPercent")
		if got != value {
			t.Fatal("percentage lost during unrelated save", got, value)
		}
	}
	saveDevice(t, s, j.New("recentHistoryPercent", "2.5"))
	if got := deviceFrom(object(s.load("device"))).Get("recentHistoryPercent"); got != 2.5 {
		t.Fatal("numeric string did not normalize", got)
	}
	for _, value := range []float64{-1, 100.1} {
		_, err := checked(func() any { return validateDevice(j.New("recentHistoryPercent", value), 0) })
		if err == nil {
			t.Fatal("invalid percentage accepted", value)
		}
	}
	_, err := checked(func() any { return validateUser(j.New("recentHistoryPercent", 2.5), "/workspace") })
	if err == nil {
		t.Fatal("profile preference shadowed shared history policy")
	}
}
