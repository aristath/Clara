# Portfolio Workflow Issues

Identified from log analysis + user input. Session: 2026-04-29.
Workflow: "Analyze Portfolio" (`76047091-62e6-4e9e-890e-af705a2be603`)

---

## Issue 1: Files → Structured Storage

**Status: In discussion**

The workflow writes `facts.md`, `thesis.md`, etc. per symbol to disk. These must be replaced with proper storage.

**Agreed direction:**
- **Structured facts** (symbol, category, date, value) → SQLite at `~/.assistant/facts.db` with real upsert semantics (`INSERT OR REPLACE WHERE symbol = ? AND category = ?`). Deduplication is guaranteed by schema, not by the LLM.
- **Unstructured research** (narrative notes, news summaries, analyst commentary) → OpenMemory (`openmemory_store`). This is what vector search is good for.
- Memory format for OpenMemory entries: `2026-04-29 | CAT.3750.AS | category | fact text`
- The workflow research step calls two tools: `store_fact(symbol, category, value)` for quantitative data, `openmemory_store(text)` for qualitative notes.
- Synthesis step queries both sources.
- Need to write a small MCP server or built-in tool wrapping SQLite (~50 lines).

**Why prompt-based deduplication was rejected:** LLMs are inconsistent — especially given Issue 7 (duplicate tool calls). OpenMemory has no native upsert/TTL/key concept. Deduplication must be in code.

---

## Issue 2: Missing Template Variables

**Status: Pending**

Steps are not threading outputs through `{{step-id.output}}` template variables.

- `parse-holdings` needs `{{fetch-data.output}}` in its prompt
- `research-holdings` loop body needs `{{item}}` properly populated
- `synthesize` needs `{{research-holdings.output}}` and `{{research-macro.output}}`
- `generate-report` needs `{{synthesize.output}}`
- `update-state` needs `{{generate-report.output}}`

Without these, steps are operating blind — they don't have the previous step's output in context.

---

## Issue 3: Missing Company Name in Loop Items

**Status: Pending**

`{{item}}` in the research loop only has `{ symbol, quantity, current_price, weight }`. No `name` field.

From the log: the model saw ticker `CAT.3750.AS` and assumed Caterpillar (CAT). It's actually CATL (Contemporary Amperex Technology), which is 60% of the portfolio — a catastrophic misidentification.

Fix: `parse-holdings` must enrich each item with `name` from the securities endpoint (`http://localhost:8000/securities`), so `{{item}}` includes `{ symbol, name, quantity, current_price, weight }`.

---

## Issue 4: Only Holdings Analyzed, Not Full Securities Universe

**Status: Pending**

The loop iterates only over current holdings (~13 positions). The Sentinel API has 17+ securities in the universe.

The workflow should analyze ALL securities — both held and unheeld — because:
- Unheeld securities may be worth buying
- Relative comparison requires the full universe

Fix: either change the loop source to the full securities list, or add a separate research pass for non-held securities.

---

## Issue 5: URL Fetching Returns Boilerplate / 403s

**Status: Pending**

From the log: `web_url_read` on Yahoo Finance and SeekingAlpha returns login walls, cookie consent pages, or 403 errors. The model then uses this boilerplate as if it were real content.

Options:
- Instruct the model to avoid paywalled sites (Yahoo Finance, SeekingAlpha, Bloomberg, FT)
- Provide a list of reliable free sources (Reuters, AP, company IR pages, SEC EDGAR)
- Use `searxng_web_search` to find article excerpts rather than fetching full pages

---

## Issue 6: Query Budget Instruction Ignored

**Status: Pending**

The prompt says "2-3 queries max" but the model consistently exceeds this. Instructional budget limits are unreliable.

Options:
- Remove the instruction and let the model run (accept higher latency)
- Enforce the budget in code: count tool calls per step, stop accepting tool calls after N
- Restructure steps to be more focused so the model naturally needs fewer queries

---

## Issue 7: Systematic Duplicate Tool Calls

**Status: Pending**

From the log: every tool call is made twice per turn. The model calls e.g. `searxng_web_search` with the same arguments back-to-back.

This is a known issue with some LLMs that use function-calling in a loop — the model doesn't "see" the result of the first call before emitting the second.

Fix options:
- Deduplication in `streamWithTools`: if the same tool+args combo is called twice in the same turn, skip the second call and return the cached result
- May be a model-specific quirk of the qwen36 model; worth testing if a prompt change helps

---

## Issue 8: synthesize / generate-report / update-state Need Rethinking

**Status: Pending**

These three steps are structurally weak:
- `synthesize` has no access to research outputs (missing template vars — see Issue 2)
- `generate-report` duplicates work `synthesize` already does
- `update-state` writes to files (see Issue 1) and never completed in the log

Proposed restructure:
- `synthesize`: receives all research outputs, produces a structured investment thesis per symbol
- `generate-report`: produces human-readable markdown report from the thesis
- `update-state`: REMOVED — replaced by incremental `store_fact` calls during research (Issue 1)

---

## Issue 9: research-macro Produces Empty Output / Disconnected

**Status: Pending**

From the log: `research-macro` ran but its output was never referenced by downstream steps. It effectively ran in isolation.

Fix:
- Add `{{research-macro.output}}` to the `synthesize` prompt (covered by Issue 2)
- Ensure `research-macro` actually produces structured output the synthesize step can use
- Consider merging macro context into the per-symbol research prompts instead of a separate step

---

## Issue 10: update-state Never Completed

**Status: Pending — likely resolved by Issue 1 fix**

From the log: `update-state` timed out or was still running when the session ended. It was trying to write files.

Once Issue 1 is resolved (SQLite + OpenMemory replacing file writes, done incrementally during research), `update-state` as a standalone step should be removed entirely. State is written during `research-holdings`, not batched at the end.

---

## Discussion Order

1. ✅ Files → Structured Storage (SQLite + OpenMemory split) — direction agreed
2. Missing template variables
3. Missing company name in loop items
4. Full securities universe
5. URL fetching / paywalled sources
6. Query budget enforcement
7. Duplicate tool calls
8. synthesize/generate-report/update-state restructure
9. research-macro disconnected
10. update-state (likely resolved by #1)
