# Epicure

An independent Go package for local cooking evidence from all three Epicure
models. Clara supplies language understanding and culinary reasoning. This
package loads the configured model bundle and evaluates ingredient baskets,
candidate additions, substitutions, pair scores, modes and direction arithmetic.
It uses shared storage for local artifact I/O and Unicode normalization for ingredient matching.

```go
config, err := epicure.LoadConfig("data/cooking.json")
// Handle err.
engine, err := epicure.Open(config)
// Handle err.
result, err := engine.Query(ctx, epicure.Request{
    Operation: "find_pairings",
    Args: epicure.Arguments{
        Ingredients: []string{"onion", "tomato", "basil"},
        CandidateQuery: "cheese",
    },
})
```

`result.perspectives` contains independent recipe-context, balanced and chemistry
rankings. Each uses cosine to the normalized mean of the basket vectors, as in
the primary stage of the [upstream pairing graph](https://github.com/KAIKAKU-AI/epicure-mcp/blob/main/src/epicure_mcp/pairings.py).
There is no aggregate confidence score. Omit `CandidateQuery` for open-ended
additions, or supply `Candidates` to evaluate specific ingredients. Dietary tags
are upstream data; the package does not infer them from food names.

The [upstream MCP matcher](https://github.com/KAIKAKU-AI/epicure-mcp/blob/main/src/epicure_mcp/matcher.py)
supplies the preparation-word and conservative word-overlap matching pattern.
Clara interprets obvious typos, plurals and synonyms before calling, and can use
`ingredient_search` to check uncertain names. Unresolved inputs produce a clear
error for repair; they are not silently dropped. No handwritten synonym list,
extra language model, or external service is used by the package.

`Open` verifies local artifacts once. The immutable engine supports concurrent
queries; returned metadata and member slices cannot mutate its model state.
Vocabulary storage is shared between the three validated models. Dish analysis
retains a bounded pair page and summary extrema, while calculating whole-dish
summaries. Its `pairingSuggestions` are separate per-model rankings.

## Configuration and process

[`data/cooking.json`](../../data/cooking.json) selects `modelsDir`, `pairPageSize`
and safeguards. Paths resolve relative to this file. Model repositories,
revisions, dimensions, vocabulary and hashes come from the selected bundle's
manifest and configs. Selecting another local bundle requires config changes,
not source edits. Restart Clara after edits. There are no environment overrides
or runtime downloads.

Clara owns one `.bin/epicure` child, keeping the models loaded outside Node's heap.
Each JSON line is a request with an `id`, `operation` and `args`; replies contain
the same ID and either `result` or `error`. Operations are cooking tool names
without `cooking_`, with the same argument names. Cancellation is `{"cancel":1}`.
The Go API also exposes `Resolve(ctx, input)`, `Search(ctx, input, limit)`, `Info()`.

```sh
printf '%s\n' '{"id":1,"operation":"find_pairings","args":{"ingredients":["onion","tomato","basil"],"candidate_query":"cheese"}}' |
  .bin/epicure data/cooking.json
```

The child checks cancellation in search, ranking and scoring loops. It exits
when stdin closes and submitted work completes, or its owner terminates it.
Safeguards currently allow 4 MiB requests, 64 MiB responses, 1 GiB per artifact,
8 MiB of pairs per page and 8 simultaneous queries; all are configurable. A full
worker rejects the new request as busy while continuing to accept cancellation.
There is no fixed query deadline or ingredient-count cap.

Dish pair pages use `pair_offset` (default 0) and `pair_limit` (default config
`pairPageSize`, currently 1000). Follow `pairsPage.nextOffset` until null using the
same ingredient order. The byte safeguard may shorten a page; remaining pairs
stay accessible. Every page includes whole-dish summaries.

## Validation

```sh
npm run cooking:build
npm run cooking:check
```

`testdata/upstream.json` records numerical expectations from the authors' pinned
Python loader and operators for all three models. It includes neighbours,
rotations, modes, baskets, candidate comparisons, pair scores and cuisine poles.
It records the loader URL/hash and model revisions. Regenerate from the repo root
in a development Python environment with NumPy and safetensors installed:

```sh
python packages/epicure/testdata/generate_upstream.py
```

No Python dependency is needed to build, run or test the Go package. The Go tests
also cover corrupt artifacts, raw metadata, input matching, concurrent callers,
cancellation, paging, byte limits and requests above the initial read buffer.

For a manual conversation check against a live configured LLM:

```sh
node scripts/eval-cooking.mjs /private/path/settings.json /tmp/cooking-report.json
```

The settings file supplies `llmBaseUrl`, `llmApiKey`, `defaultModel`, and optional
`defaultReasoningEffort`. This runs Clara's actual agent loop, cooking schemas and
tools with an isolated cooking context. It exercises pantry cooking, spelling
variations, synonyms/preparation, and substitutions, recording calls and answers.
It is not a deployed chat-UI test; review the answers against the recorded model
evidence as well as checking that tool execution succeeded.

See [Clara's cooking documentation](../../docs/cooking.md) for the full tool
surface. Artifact licenses and notices remain in `data/models/epicure`.
