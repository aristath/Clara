package domains

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaFingerprintMatchesOriginalGenerationRecords(t *testing.T) {
	data, err := os.ReadFile("testdata/media-fingerprint-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "67874fb5a9507f6520112388a827fd5149c5c8c7" || fixture.Get("node") != "v24.22.2" || len(values(fixture.Get("cases"))) != 9 {
		t.Fatal("Changed generation fingerprint capture provenance")
	}
	for _, value := range values(fixture.Get("cases")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("name")), func(t *testing.T) {
			input := objectValue(row.Get("input"))
			if _, err := j.DecodeSpecialNumbers(input, values(input.Get("numbers"))); err != nil {
				t.Fatal(err)
			}
			actual, err := mediaFingerprint(input.Get("value"))
			if err != nil || actual != row.Get("sha256") {
				t.Fatal(actual, err, row.Get("sha256"))
			}
		})
	}
}
