package sounds

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"

	"testing"
)

func fixture(t *testing.T) *j.Object {
	t.Helper()
	data, err := os.ReadFile("testdata/catalog-inputs.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return obj(value)
}
