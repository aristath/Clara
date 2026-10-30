package media

import (
	"bytes"
	"encoding/base64"
	"os"
	"testing"
)

func TestPredecessorFactsAndNames(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var f Record
	if err = decode(data, &f); err != nil {
		t.Fatal(err)
	}
	for _, v := range list(f["safeNames"]) {
		r := object(v)
		if result := SafeName(text(r["value"])); result != boolean(r["result"]) {
			t.Errorf("name %q: %v", r["value"], result)
		}
	}
	for _, v := range list(f["filenames"]) {
		r := object(v)
		result, err := Filename(r["value"])
		if expected := text(r["error"]); expected != "" {
			if err == nil || err.Error() != expected {
				t.Errorf("filename %q: %v", r["value"], err)
			}
		} else if err != nil || result != text(r["result"]) {
			t.Errorf("filename %q: %s %v", r["value"], result, err)
		}
	}
	for i, v := range list(f["facts"]) {
		r := object(v)
		data, _ := base64.StdEncoding.DecodeString(text(r["data"]))
		result := Record{"mimeType": Sniff(data), "dimensions": Dimensions(data, text(r["mimeType"]))}
		encoded, _ := encode(result)
		expected, _ := encode(r["result"])
		if !bytes.Equal(encoded, expected) {
			t.Fatalf("fact %d: got %v want %v", i, result, r["result"])
		}
	}
}
