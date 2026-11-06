package chatcontext

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestWordBoundariesMatchCapturedIntlSegmenter(t *testing.T) {
	data, err := os.ReadFile("testdata/word-boundaries.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for i, value := range array(object(fixture).Get("cases")) {
		row := object(value)
		count, err := CompactWordCount(array(row.Get("segments")))
		if err != nil || float64(count) != number(row.Get("count")) {
			t.Fatalf("case %d: got %d %v, expected %v", i, count, err, row.Get("count"))
		}
	}
}
