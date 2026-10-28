# Cooking

Clara uses three local Epicure models to support cooking advice. Clara interprets
ordinary ingredient wording and creates the recipe; Epicure supplies learned
relationships between ingredients. Nothing calls the public Epicure server.

| Perspective      | Model                  | Contribution                                     |
| ---------------- | ---------------------- | ------------------------------------------------ |
| `recipe_context` | `Kaikaku/epicure-cooc` | Ingredients cooked together in the recipe corpus |
| `balanced`       | `Kaikaku/epicure-core` | Recipe relationships blended with chemistry      |
| `chemistry`      | `Kaikaku/epicure-chem` | Compound-mediated flavour relationships          |

All three contribute to ordinary basket queries. Their rankings remain separate.
Cosine scores are similarities within a model, not recipe counts, probabilities,
or a combined measure of taste. Clara interprets agreement and disagreement.

## Cooking workflow

For “I have onions, tomatoes and basil; what can I cook, and which cheese fits?”,
Clara interprets the wording and can call:

```json
{
  "ingredients": ["onion", "tomato", "basil"],
  "candidate_query": "cheese"
}
```

These are arguments to `cooking_find_pairings`. The result contains a ranked list
for each model under `data.perspectives`. Leave out `candidate_query` to explore
additions across the vocabulary. Supply `candidates` to compare particular
cheeses, substitutes, or ingredients already available. Both restrictions can be
used together. The scores use the normalized mean of the ingredient vectors,
following the upstream pairing graph's primary seed-centroid calculation.

Clara uses the evidence to recommend useful dishes and explain cheese choices,
substitutions, preparation, and cooking methods. Recipe instructions are Clara's
culinary interpretation. Attribute a finding to a model only when its returned
results support it; an ingredient appearing in one list need not appear in all.

### Ingredient wording

Clara handles obvious spelling, plurals and synonyms before making tool calls:
users do not need to know the model's underscore identifiers. The Go resolver
also follows the upstream MCP preparation-word and conservative word-overlap
matching steps. There is no handwritten synonym dictionary or separate text
model inside the Go package.

Use `cooking_ingredient_search` to check uncertain vocabulary coverage. It lists
literal name matches, with exact normalized names first. When a lookup fails,
Clara can correct wording or search for an appropriate supported equivalent.
Genuinely unclear ingredients require clarification; do not silently discard an
ingredient or claim the model evaluated one it does not contain.

## Tools

Discover tools with `tools_list({"group":"cooking"})`. Results are under `data`.
All exposed limits are positive integers; callers can request more results.

| Tool                           | Inputs and result                                                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cooking_find_pairings`        | `ingredients`; optional `candidates`, `candidate_query`, `perspective`, `limit`, `diet`, `include_groups`, `exclude_groups`, `exclude_ingredients`. Default: all models, 12 results per model.                                                                 |
| `cooking_ingredient_search`    | `query`, optional `limit` (10); supported ingredient names and model provenance.                                                                                                                                                                               |
| `cooking_ingredient_profile`   | `ingredient`; neighbours, modes, cuisine evidence and upstream metadata across all models.                                                                                                                                                                     |
| `cooking_neighbors`            | `ingredient`, optional `perspective`, `limit` (10); nearest ingredients for substitutes or additions.                                                                                                                                                          |
| `cooking_pairing_score`        | `ingredient_a`, `ingredient_b`; pair similarity, rank and percentile in each model.                                                                                                                                                                            |
| `cooking_dish_analysis`        | `ingredients` (at least two); optional `limit` (10 addition suggestions per model), `pair_offset` (0), `pair_limit` (config default). Mean pair cosine (`meanPairCosine`), most/least similar pairs, `pairs`, `pairsPage`, and per-model `pairingSuggestions`. |
| `cooking_compare_perspectives` | `ingredient`, optional `limit` (10); per-model neighbours, shared list entries and distinctive suggestions. Shared entries are overlaps, not an aggregate confidence.                                                                                          |
| `cooking_morph`                | `seed`, `target`; optional `perspective`, `angle_degrees` (25), `limit` (10); direction-based ingredient exploration. Any finite angle is accepted.                                                                                                            |
| `cooking_pareto_navigate`      | `seed`, `target`; optional `perspective`, `limit` (12); proximity versus target-alignment trade-offs.                                                                                                                                                          |
| `cooking_list_targets`         | `kind` (`direction` or `mode`); optional `perspective`, literal `query`, `limit` (20); available transformation targets.                                                                                                                                       |
| `cooking_closest_modes`        | `ingredient`; optional `perspective`, `kind` (`binary`, `continuous`, `factor`), `limit` (5); nearby learned modes with complete member lists.                                                                                                                 |
| `cooking_cultural_profile`     | `ingredient`; cuisine-direction evidence across all models.                                                                                                                                                                                                    |
| `cooking_compare_targets`      | `target_a`, `target_b`, optional `perspective`; cosine between targets.                                                                                                                                                                                        |

Single-perspective tools default to `balanced`. Aliases `cooc`/`practical`, `core`,
and `chem` are accepted. `all` applies to pairing queries. A target has the form
`{"kind":"ingredient","name":"lemon"}` or uses `kind:"direction"` / `kind:"mode"`
with an identifier discovered through `cooking_list_targets`.

Rank/percentile values for candidate lists are relative to eligible candidates
in that model. Pairing-score percentiles compare against that model's other
ingredients. Dietary fields and filters use the upstream metadata unchanged;
the dataset contains errors, so Clara must apply culinary judgment. Epicure
relationships and tags do not certify allergies, nutrition or food safety.

For another page of dish pairs, repeat the same ingredients with
`pairsPage.nextOffset` until it is null. Pair order follows ingredient order.
Summaries and addition suggestions cover the whole dish regardless of the page.

## Implementation and configuration

[`packages/epicure`](../packages/epicure/README.md) is an independent Go package.
TypeScript defines the tools and forwards requests to one `.bin/epicure` child.
The child loads local models once and runs calculations outside Node's event
loop. Requests and responses are correlated JSON lines. Cancellation stops that
request's calculation without cancelling another caller.

[`data/cooking.json`](../data/cooking.json) selects the model bundle directory and
operational settings. Relative paths resolve from the config file. The selected
bundle's manifest supplies model repositories, revisions, dimensions, vocabulary
and hashes. Edit config/manifest data to select models; source changes are not
required. Restart Clara to reload the config. There are no environment overrides
or runtime downloads. Licenses and provenance remain in `data/models/epicure`.

Current configurable safeguards allow 4 MiB requests, 64 MiB responses, 1 GiB per
artifact, 8 MiB of pairs per page, and 8 simultaneous worker queries. The default
pair page has 1000 entries. A full worker returns a per-request busy error and
continues accepting cancellation. There is no query deadline or ingredient-count
cap. Dish analysis retains only its page and summary extrema, keeping memory
bounded while all pairs contribute to the summary.

`npm run cooking:build` builds the child; normal builds/dev/tests include it.
`npm run cooking:check` runs the Go race tests and vet. Numerical references are
produced with the authors' pinned `epicure.py`; see the package README for
regeneration and live cooking validation.
