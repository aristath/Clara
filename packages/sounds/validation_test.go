package sounds

import (
	"context"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDurationUsesFiniteWholeMilliseconds(t *testing.T) {
	q := scope(t)
	if call(t, q, "duration").Get("result") != float64(30000) {
		t.Fatal("temporary loop default changed")
	}
	for input, expected := range map[string]float64{"20s": 20000, " 1.5s ": 1500, "500ms": 500} {
		if call(t, q, "duration", "value", input).Get("result") != expected {
			t.Fatal(input)
		}
	}
	for _, input := range []any{nil, float64(20), "", "0s", "-1s", "Infinitys", "forever", "20", "0.1ms", "999999999999s"} {
		reply := Run(context.Background(), q.Copy().Merge(j.New("op", "duration", "value", input)))
		if !reply.Has("error") {
			t.Fatal("invalid duration admitted", input)
		}
	}
}

func TestInvalidCatalogEditsLeaveTheOriginalAvailable(t *testing.T) {
	q := scope(t)
	call(t, q, "publish", "plan", plan(t, q))
	original := call(t, q, "load").Get("result")
	for _, patch := range []*j.Object{
		j.New("recordings", []any{}),
		j.New("presets", []any{j.New("name", "laugh", "sequence", "laugh", "enabled", true)}),
		j.New("presets", []any{j.New("name", "missing-sound", "sequence", "missing", "enabled", true)}),
		j.New("presets", []any{j.New("name", "cycle", "sequence", "cycle", "enabled", true)}),
		j.New("presets", []any{j.New("name", "choice", "sequence", "oneOf(laugh,missing)", "enabled", true)}),
		j.New("presets", []any{j.New("name", "choice", "sequence", "oneOf(laugh,choice)", "enabled", true)}),
	} {
		value := obj(j.Clone(original)).Merge(patch)
		reply := Run(context.Background(), q.Copy().Merge(j.New("op", "prepare-save", "value", value)))
		if !reply.Has("error") {
			t.Fatal("invalid catalog admitted", value)
		}
		if !j.DeepEqual(call(t, q, "load").Get("result"), original) {
			t.Fatal("rejected edit changed durable catalog")
		}
	}
}
