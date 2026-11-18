package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"sync"
	"testing"
)

func TestInterpretationKeepsCallerStateAcrossConcurrentRequests(t *testing.T) {
	engine := NewEngine()
	defer engine.Close()
	q := j.New("domain", "interpretation", "op", "validate", "args", []any{j.New("id", "example", "name", "Example", "enabled", false, "steps", []any{}, "schedule", nil)}, "missing", []any{[]any{float64(0), "schedule"}})
	before := jsonText(q)
	var group sync.WaitGroup
	for range 12 {
		group.Go(func() {
			for range 20 {
				result := engine.Execute(q)
				if result.Has("error") {
					t.Error(jsonText(result))
				}
			}
		})
	}
	group.Wait()
	if jsonText(q) != before {
		t.Fatal("caller input was mutated")
	}
	if len(engine.owners) != 0 {
		t.Fatal("interpretation created a filesystem owner")
	}
}
func TestInterpretationFailureDoesNotPoisonTheWorker(t *testing.T) {
	engine := NewEngine()
	defer engine.Close()
	failed := engine.Execute(j.New("domain", "interpretation", "op", "output", "args", []any{"No JSON here"}))
	if object(failed.Get("error")).Get("syntax") != "No JSON here" {
		t.Fatal("syntax diagnostic lost")
	}
	malformed := engine.Execute(j.New("domain", "interpretation", "op", "validate", "args", []any{}, "missing", []any{[]any{float64(100)}}))
	if !malformed.Has("error") {
		t.Fatal("damaged transport was not isolated")
	}
	good := engine.Execute(j.New("domain", "interpretation", "op", "output", "args", []any{"{ready: True,}"}))
	if good.Get("value") != `{"ready":true}` {
		t.Fatalf("healthy request failed after damage: %s", jsonText(good))
	}
}

func TestDefinitionNormalizesEquivalentInputsWithoutLosingValues(t *testing.T) {
	q := j.New("op", "validate", "args", []any{j.New("id", "normalization", "name", "Normalization", "enabled", "false", "schedulePolicy", j.New("staleAfterSeconds", "20", "runWhen", "immediate", "priority", "7"), "steps", []any{j.New("id", "command", "type", "shell", "timeout", "3.8", "config", j.New("command", "printf ok")), j.New("id", "loop", "type", "loop", "itemsFrom", "items.json", "concurrency", "2", "body", []any{}), j.New("id", "until", "type", "until", "stopStepId", "stop", "stopEquals", nil, "maxIterations", "4", "body", []any{j.New("id", "stop", "type", "prompt", "config", j.New("prompt", "Done?"))})})})
	value, err := interpretationRequest(q)
	if err != nil {
		t.Fatal(err)
	}
	p := object(value)
	steps := array(p.Get("steps"))
	if p.Get("enabled") != false || object(p.Get("schedulePolicy")).Get("priority") != float64(7) || object(steps[0]).Get("timeout") != float64(3) || object(steps[1]).Get("concurrency") != float64(2) || object(steps[2]).Get("maxIterations") != float64(4) || !object(steps[2]).Has("stopEquals") || object(steps[2]).Get("stopEquals") != nil {
		t.Fatalf("equivalent inputs or explicit null changed: %s", jsonText(value))
	}
}
