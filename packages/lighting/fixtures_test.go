package lighting

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func animationFixture(t *testing.T) *j.Object {
	t.Helper()
	data, err := os.ReadFile("testdata/animation.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return object(v)
}
