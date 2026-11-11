package domains

import (
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestImageCatalogExposesRequiredAdapterLock(t *testing.T) {
	config := j.New("operations", []any{"generate"}, "fields", []any{j.New("key", "adapters", "catalog", "adapters.json")},
		"properties", j.New("generate", j.New("adapters", j.New("type", "array", "items", j.New("type", "object")))))
	read := func(string) (any, error) {
		return []any{j.New("id", "required-example", "name", "Required example", "pipeline", "krea2", "strength", 1, "always_load", true)}, nil
	}
	fields, _, err := imageCatalogFields(read, "krea2", "example-model", config)
	if err != nil {
		t.Fatal(err)
	}
	choice := objectValue(values(objectValue(fields[0]).Get("choices"))[0])
	if choice.Get("always_load") != true || choice.Get("strength") != float64(1) {
		t.Fatal("The editor lost the required adapter lock", choice)
	}
}
