package epicure

import (
	"context"
	"fmt"
	"slices"
	"strings"
)

// Resolve uses the upstream MCP preparation and word-overlap matching steps.
// It does not infer semantic synonyms or spelling corrections.
func (e *Engine) Resolve(ctx context.Context, input string) (Match, error) {
	if err := ctx.Err(); err != nil {
		return Match{}, err
	}
	query := normalizeName(input)
	if query == "" {
		return Match{}, fmt.Errorf("Ingredient must not be blank")
	}
	lookup := func(name, method string) (Match, bool) {
		_, ok := e.index[name]
		return Match{Input: input, Name: name, Method: method, Metadata: e.metadataFor(name)}, ok
	}
	if match, ok := lookup(query, "vocabulary"); ok {
		return match, nil
	}
	kept := []string{}
	for word := range strings.SplitSeq(query, "_") {
		if !preparationWords[word] {
			kept = append(kept, word)
		}
	}
	if match, ok := lookup(strings.Join(kept, "_"), "preparation_removed"); ok {
		return match, nil
	}
	// Upstream's conservative word-overlap step requires two shared meaningful
	// words for multi-word inputs, avoiding matches such as butter -> peanut butter.
	queryWords := wordSet(query)
	best, bestOverlap := "", 0.0
	for _, name := range e.names {
		if err := ctx.Err(); err != nil {
			return Match{}, err
		}
		candidateWords := wordSet(name)
		common, meaningful := 0, 0
		for word := range candidateWords {
			if queryWords[word] {
				common++
				if !preparationWords[word] {
					meaningful++
				}
			}
		}
		if meaningful == 0 || (meaningful < 2 && (len(queryWords) > 1 || len(candidateWords) > 1)) {
			continue
		}
		overlap := float64(common) / float64(max(len(queryWords), len(candidateWords)))
		if overlap > bestOverlap {
			best, bestOverlap = name, overlap
		}
	}
	if best != "" {
		match, _ := lookup(best, "word_overlap")
		return match, nil
	}
	return Match{}, fmt.Errorf("Unknown ingredient %q. Use ingredient_search with shorter or alternative wording to find a supported name; correct obvious spelling, plurals or synonyms before retrying", input)
}

// Search lists literal substring matches from the model vocabulary. An exact
// normalized name comes first; remaining names follow alphabetical order.
func (e *Engine) Search(ctx context.Context, input string, limit int) ([]Match, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	query := normalizeName(input)
	results := []Match{}
	if query == "" || limit <= 0 {
		return results, nil
	}
	names := []string{}
	for _, name := range e.names {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if name != query && strings.Contains(name, query) {
			names = append(names, name)
		}
	}
	slices.SortFunc(names, compareNames)
	if _, ok := e.index[query]; ok {
		results = append(results, Match{Name: query, Method: "vocabulary", Metadata: e.metadataFor(query)})
	}
	for _, name := range take(names, limit-len(results)) {
		results = append(results, Match{Name: name, Method: "substring", Metadata: e.metadataFor(name)})
	}
	return results, ctx.Err()
}

// Preparation words are taken from the MIT-licensed Epicure MCP matcher:
// https://github.com/KAIKAKU-AI/epicure-mcp/blob/main/src/epicure_mcp/matcher.py
// Spelling, plurals and semantic synonyms are handled by Clara's language model.
var preparationWords = wordSet("ground_fresh_dried_smoked_raw_whole_chopped_minced_sliced_diced_crushed_grated_shredded_frozen_canned_roasted_toasted_blanched_steamed_fried_grilled_baked_boiled_poached_braised_pickled_fermented_unsalted_salted_sweetened_unsweetened_organic_boneless_skinless_lean_light_dark_baby_young_aged_powdered_flaked_dehydrated_concentrated_hot_warm_cold_plain_natural_pure_cooked_uncooked_prepared")

func wordSet(name string) map[string]bool {
	words := map[string]bool{}
	for word := range strings.SplitSeq(name, "_") {
		words[word] = true
	}
	return words
}
