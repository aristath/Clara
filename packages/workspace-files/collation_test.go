package workspacefiles

import (
	"encoding/json"
	"os"
	"testing"
)

func TestFilenameOrderingMatchesActualNodeICU(t *testing.T) {
	data, err := os.ReadFile("testdata/collation-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var capture struct {
		Names       []string
		Comparisons [][]int
	}
	if err := json.Unmarshal(data, &capture); err != nil {
		t.Fatal(err)
	}
	order, err := NewLocaleOrder()
	if err != nil {
		t.Fatal(err)
	}
	defer order.Close()
	for i, left := range capture.Names {
		for k, right := range capture.Names {
			got := order.CompareString(left, right)
			if got != capture.Comparisons[i][k] {
				t.Errorf("%q / %q: got %d, want %d", left, right, got, capture.Comparisons[i][k])
			}
		}
	}
	if err := order.Err(); err != nil {
		t.Fatal(err)
	}
}
