# Cooking Tools

Clara's Cooking capability runs entirely on the Clara device. It does not call
the public Epicure MCP server or any hosted inference API. The runtime is a
small native TypeScript vector engine over three pinned Epicure models:

| Clara perspective | Epicure model          | Best used for                                  |
| ----------------- | ---------------------- | ---------------------------------------------- |
| `recipe_context`  | `Kaikaku/epicure-cooc` | Conventional ingredients seen together         |
| `balanced`        | `Kaikaku/epicure-core` | Recipe evidence blended with food chemistry    |
| `chemistry`       | `Kaikaku/epicure-chem` | Molecular affinity and less conventional ideas |

The aliases `cooc`/`practical`, `core`, and `chem` are accepted. The artifacts,
licenses, source revisions, and SHA-256 checksums live in
`data/models/epicure/`. Every artifact is verified before its model is loaded.
Models load lazily once per process and share the same 1,790-ingredient,
300-dimensional vocabulary.

## Chef workflow

Use `cooking_ingredient_search` first when an ingredient may not match the
canonical vocabulary. For a normal pairing question, use
`cooking_find_pairings` with `perspective: "all"`; it reports each model and a
consensus based on within-model percentile ranks rather than incorrectly
averaging raw cosine scales. Use `cooking_dish_analysis` for an existing dish
and `cooking_compare_perspectives` when the distinction between conventional
and chemistry-led ideas matters.

The directional tools support deliberate exploration:

1. Find exact direction or mode identifiers with `cooking_list_targets`.
2. Use `cooking_morph` for an angle-controlled move toward that target.
3. Use `cooking_pareto_navigate` when both similarity to the starting
   ingredient and target alignment must be preserved as explicit objectives.

## Tool surface

| Tool                           | Purpose                                                  |
| ------------------------------ | -------------------------------------------------------- |
| `cooking_ingredient_search`    | Resolve aliases, partial names, and canonical names      |
| `cooking_ingredient_profile`   | Cross-model ingredient, mode, cuisine, and metadata view |
| `cooking_neighbors`            | Nearest ingredients in one perspective                   |
| `cooking_find_pairings`        | Basket-aware, constrained, single- or multi-model ideas  |
| `cooking_pairing_score`        | Exact pair ranks and percentiles in all models           |
| `cooking_dish_analysis`        | Pairwise cohesion, weak links, and bridge ingredients    |
| `cooking_compare_perspectives` | Conventional, balanced, and chemistry comparison         |
| `cooking_morph`                | Angle-controlled exploration toward a culinary target    |
| `cooking_pareto_navigate`      | Non-dominated seed-similarity/target-alignment frontier  |
| `cooking_list_targets`         | Search available directions and learned modes            |
| `cooking_closest_modes`        | Explain an ingredient through nearby learned modes       |
| `cooking_cultural_profile`     | Compare seven cuisine directions across all models       |
| `cooking_compare_targets`      | Compare two ingredients, directions, or modes            |

## Exact inputs and results

Discover each tool with `tools_list({"group":"cooking"})`. Start with
`cooking_ingredient_search({"query":"aubergine","limit":5})`, then use canonical
`name` values from `data.results` in later calls. Tool results put their computed
fields under `data`. A failed ingredient lookup requires a search or clarification,
not an invented vocabulary entry.

All exposed `limit` values are integers 1–50. Single-perspective operations default
to `balanced`; `cooking_find_pairings` defaults to `all`. `all` is not accepted by
the single-perspective tools. This cooking perspective is independent of LLM
reasoning effort or playbook options.

- `cooking_ingredient_search`: required `query`; limit defaults to 10.
- `cooking_ingredient_profile`: required `ingredient`; returns cross-model
  profile, metadata, modes, and cultural directions.
- `cooking_neighbors`: required `ingredient`; optional `perspective`, `limit`
  (default 10). Ranked ingredients are in `data.results`.
- `cooking_find_pairings`: required `ingredients` array (1–30); optional
  `perspective`, `limit` (default 12), `diet` (`any`, `vegetarian`, `vegan`, default
  any), `include_groups`, `exclude_groups`, `exclude_ingredients` (string arrays,
  at most 30 each). Use metadata group names returned by ingredient profiles.
  Read `data.perspectives` and `data.consensus`; they express different evidence.
- `cooking_pairing_score`: required `ingredient_a` and `ingredient_b`; compares
  the pair across all three perspectives.
- `cooking_dish_analysis`: required `ingredients` (2–30); optional `limit`
  (default 10). Returns pairs, perspectives, and `bridgeSuggestions`.
- `cooking_compare_perspectives`: required `ingredient`; optional `limit`
  (default 10), returning consensus and distinctive suggestions.
- `cooking_morph`: required `seed` and `target`; optional `perspective`,
  `angle_degrees` (0–90, default 25), and `limit` (default 10).
- `cooking_pareto_navigate`: required `seed` and `target`; optional `perspective`
  and `limit` (default 12). Results are a frontier with two objectives, not a
  universal ranking of tastiness.
- `cooking_list_targets`: required `kind` (`direction` or `mode`); optional
  `query`, `perspective`, `limit` (default 20). Names are in `data.targets`.
- `cooking_closest_modes`: required `ingredient`; optional `perspective`,
  `kind` (`binary`, `continuous`, `factor`), `limit` (default 5).
- `cooking_cultural_profile`: required `ingredient`; compares all perspectives.
- `cooking_compare_targets`: required `target_a` and `target_b`; optional
  `perspective`. Returns their cosine similarity.

A target is an object `{"kind":"ingredient","name":"<canonical ingredient>"}`,
or uses `kind:"direction"` / `kind:"mode"` and an exact name discovered by
`cooking_list_targets` for that perspective. Do not pass a target as a plain string.
For example, pairing suggestions use
`cooking_find_pairings({"ingredients":["tomato","basil"],"perspective":"all","limit":8})`.

## Boundaries

The models describe relationships in recipe and chemistry data; they do not
generate recipes, quantities, cooking times, temperatures, or food-safety
instructions. Clara must combine their evidence with ordinary culinary
reasoning. Cuisine directions are suggestive geometry, not claims of cultural
authenticity. Dietary tags are conservatively corrected for obvious upstream
misclassifications, but remain dataset metadata and are never an allergy or
medical guarantee.
