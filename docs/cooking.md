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

## Boundaries

The models describe relationships in recipe and chemistry data; they do not
generate recipes, quantities, cooking times, temperatures, or food-safety
instructions. Clara must combine their evidence with ordinary culinary
reasoning. Cuisine directions are suggestive geometry, not claims of cultural
authenticity. Dietary tags are conservatively corrected for obvious upstream
misclassifications, but remain dataset metadata and are never an allergy or
medical guarantee.
