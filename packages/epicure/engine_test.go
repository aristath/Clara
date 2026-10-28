package epicure

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func testEngine(t testing.TB) *Engine {
	t.Helper()
	config, err := LoadConfig("../../data/cooking.json")
	if err != nil {
		t.Fatal(err)
	}
	engine, err := Open(config)
	if err != nil {
		t.Fatal(err)
	}
	return engine
}
func TestUpstreamModelCalculations(t *testing.T) {
	e := testEngine(t)
	data, err := os.ReadFile("testdata/upstream.json")
	if err != nil {
		t.Fatal(err)
	}
	var reference struct {
		Cases []struct {
			Request Request `json:"request"`
			Result  any     `json:"result"`
		} `json:"cases"`
	}
	if err = json.Unmarshal(data, &reference); err != nil {
		t.Fatal(err)
	}
	for index, test := range reference.Cases {
		t.Run(fmt.Sprintf("%02d_%s", index, test.Request.Operation), func(t *testing.T) {
			result, err := e.Query(t.Context(), test.Request)
			if err != nil {
				t.Fatal(err)
			}
			encoded, err := json.Marshal(result)
			if err != nil {
				t.Fatal(err)
			}
			var actual any
			if err = json.Unmarshal(encoded, &actual); err != nil {
				t.Fatal(err)
			}
			compare(t, "result", test.Result, actual)
		})
	}
}
func compare(t *testing.T, path string, want, got any) {
	t.Helper()
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			t.Fatalf("%s: want object, got %T", path, got)
		}
		for key, value := range w {
			compare(t, path+"."+key, value, g[key])
		}
	case []any:
		g, ok := got.([]any)
		if !ok || len(w) != len(g) {
			t.Fatalf("%s: array lengths differ: want %d, got %v", path, len(w), got)
		}
		for i, v := range w {
			compare(t, fmt.Sprintf("%s[%d]", path, i), v, g[i])
		}
	case float64:
		g, ok := got.(float64)
		if !ok || math.Abs(w-g) > 1e-6 {
			t.Fatalf("%s: want %.9f, got %v", path, w, got)
		}
	default:
		if want != got {
			t.Fatalf("%s: want %v, got %v", path, want, got)
		}
	}
}
func TestRejectedInputsAndCancellation(t *testing.T) {
	e := testEngine(t)
	zero := 0
	for _, r := range []Request{{Operation: "neighbors", Args: Arguments{Ingredient: "pepper"}}, {Operation: "neighbors", Args: Arguments{Ingredient: "definitely-not-food"}}, {Operation: "neighbors", Args: Arguments{Ingredient: "rice", Perspective: "magic"}}, {Operation: "find_pairings"}, {Operation: "dish_analysis", Args: Arguments{Ingredients: []string{"rice", "rice"}}}, {Operation: "neighbors", Args: Arguments{Ingredient: "rice", Limit: &zero}}, {Operation: "pairing_score", Args: Arguments{IngredientA: "rice", IngredientB: "rice"}}, {Operation: "morph", Args: Arguments{Seed: "rice", Target: Target{Kind: "flavour", Name: "sweet"}}}, {Operation: "find_pairings", Args: Arguments{Ingredients: []string{"rice"}, Diet: "pescatarian"}}, {Operation: "closest_modes", Args: Arguments{Ingredient: "miso", Kind: "cluster"}}} {
		if _, err := e.Query(t.Context(), r); err == nil {
			t.Fatalf("accepted invalid request: %+v", r)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := e.Query(ctx, Request{Operation: "neighbors", Args: Arguments{Ingredient: "rice"}}); err != context.Canceled {
		t.Fatalf("cancellation lost: %v", err)
	}
}
func BenchmarkNeighbors(b *testing.B) {
	e := testEngine(b)
	r := Request{Operation: "neighbors", Args: Arguments{Ingredient: "chicken", Perspective: "balanced"}}
	b.ResetTimer()
	for b.Loop() {
		if _, err := e.Query(context.Background(), r); err != nil {
			b.Fatal(err)
		}
	}
}

func TestDishPagesPreserveWholeDishSummaryAndPairOrder(t *testing.T) {
	e := testEngine(t)
	ingredients := []string{"tomato", "basil", "rice", "onion", "garlic"}
	all, small := 100, 3
	full, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: Arguments{Ingredients: ingredients, PairLimit: &all}})
	if err != nil {
		t.Fatal(err)
	}
	var collected []dishPair
	offset := 0
	for {
		result, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: Arguments{Ingredients: ingredients, PairLimit: &small, PairOffset: offset}})
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(result["perspectives"], full["perspectives"]) || !reflect.DeepEqual(result["pairingSuggestions"], full["pairingSuggestions"]) {
			t.Fatal("paging changed the whole-dish summary")
		}
		collected = append(collected, result["pairs"].([]dishPair)...)
		page := result["pairsPage"].(Object)
		if page["nextOffset"] == nil {
			break
		}
		offset = page["nextOffset"].(int)
	}
	if !reflect.DeepEqual(collected, full["pairs"]) {
		t.Fatal("paged pairs were lost, duplicated or reordered")
	}
	beyond, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: Arguments{Ingredients: ingredients, PairOffset: 100}})
	if err != nil || len(beyond["pairs"].([]dishPair)) != 0 || beyond["pairsPage"].(Object)["nextOffset"] != nil {
		t.Fatalf("invalid end page: %v, %v", beyond, err)
	}
	e.maxPairPageBytes = 400
	limited, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: Arguments{Ingredients: ingredients, PairLimit: &all}})
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(limited["pairs"])
	next := limited["pairsPage"].(Object)["nextOffset"]
	if len(data) > 400 || next == nil || len(limited["pairs"].([]dishPair)) == 0 {
		t.Fatalf("byte paging failed: %s, %v", data, next)
	}
	e.maxPairPageBytes = 1
	if _, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: Arguments{Ingredients: ingredients}}); err == nil {
		t.Fatal("accepted a page budget too small for one pair")
	}
	zero := 0
	for _, args := range []Arguments{{Ingredients: ingredients, PairLimit: &zero}, {Ingredients: ingredients, PairOffset: -1}} {
		if _, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: args}); err == nil {
			t.Fatal("accepted invalid paging arguments")
		}
	}
}

func TestLargeDishKeepsOnlyTheRequestedPage(t *testing.T) {
	e := testEngine(t)
	limit := 5
	result, err := e.Query(t.Context(), Request{Operation: "dish_analysis", Args: Arguments{Ingredients: e.names, PairLimit: &limit}})
	if err != nil {
		t.Fatal(err)
	}
	page := result["pairsPage"].(Object)
	total := len(e.names) * (len(e.names) - 1) / 2
	if len(result["pairs"].([]dishPair)) != limit || page["total"] != total || page["nextOffset"] != limit {
		t.Fatalf("large dish paging failed: %v", page)
	}
	data, _ := json.Marshal(result)
	if len(data) > 100000 {
		t.Fatalf("large dish retained its pair matrix: %d bytes", len(data))
	}
}

func TestRunningDishStopsOnCancellation(t *testing.T) {
	e := testEngine(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := e.Query(ctx, Request{Operation: "dish_analysis", Args: Arguments{Ingredients: e.names}})
		done <- err
	}()
	time.Sleep(20 * time.Millisecond)
	cancel()
	select {
	case err := <-done:
		if err != context.Canceled {
			t.Fatalf("cancellation lost: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled query kept computing")
	}
}

func TestUpstreamNameMatchingAndCatalogueSearch(t *testing.T) {
	e := testEngine(t)
	for _, input := range []string{"scallion", " SCALLION ", "scallion oil", "crème fraîche", "fresh minced ginger"} {
		if _, err := e.Resolve(t.Context(), input); err != nil {
			t.Fatalf("canonical input %q: %v", input, err)
		}
	}
	for _, input := range []string{"scallions", "green onion", "spring onion", "aubergine", "gigner", "pepper"} {
		if _, err := e.Resolve(t.Context(), input); err == nil || !strings.Contains(err.Error(), "Unknown ingredient") {
			t.Fatalf("non-canonical wording %q was inferred: %v", input, err)
		}
	}
	for _, input := range []string{"aubergine", "scallions", "gigner", strings.Repeat("z", 100000)} {
		matches, err := e.Search(t.Context(), input, 10)
		if err != nil || len(matches) != 0 {
			t.Fatalf("non-literal search %q: %+v, %v", input, matches, err)
		}
	}
	matches, err := e.Search(t.Context(), "scallion", 10)
	if err != nil || len(matches) != 2 || matches[0].Name != "scallion" || matches[1].Name != "scallion_oil" {
		t.Fatalf("literal search: %+v, %v", matches, err)
	}
	// Verify the complete installed vocabulary remains directly addressable.
	for _, name := range e.names {
		match, err := e.Resolve(t.Context(), name)
		if err != nil || match.Name != name {
			t.Fatalf("canonical ingredient %s lost: %+v, %v", name, match, err)
		}
	}
}

func TestResultCountStopsAtAvailableModelData(t *testing.T) {
	e := testEngine(t)
	limit := 1000000
	result, err := e.Query(t.Context(), Request{Operation: "neighbors", Args: Arguments{Ingredient: "rice", Limit: &limit}})
	if err != nil || len(result["results"].([]Ranked)) != len(e.names)-1 {
		t.Fatalf("count was capped independently of model data: %v", err)
	}
}

func TestCandidateQueriesKeepAllModelEvidenceSeparate(t *testing.T) {
	e := testEngine(t)
	result, err := e.Query(t.Context(), Request{Operation: "find_pairings", Args: Arguments{Ingredients: []string{"onion", "tomato", "basil"}, CandidateQuery: "cheese"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := result["consensus"]; ok {
		t.Fatal("invented cross-model score returned")
	}
	models := result["perspectives"].(Object)
	if len(models) != 3 {
		t.Fatalf("lost a perspective: %v", models)
	}
	for _, p := range perspectives {
		rows := models[p].([]Ranked)
		if len(rows) == 0 {
			t.Fatalf("no cheese evidence for %s", p)
		}
		for _, row := range rows {
			if !strings.Contains(row.Ingredient, "cheese") {
				t.Fatalf("candidate restriction lost: %s", row.Ingredient)
			}
		}
	}
	_, err = e.Query(t.Context(), Request{Operation: "find_pairings", Args: Arguments{Ingredients: []string{"rice"}, Candidates: []string{"fictional_food"}}})
	if err == nil {
		t.Fatal("silently discarded an unsupported candidate")
	}
}
