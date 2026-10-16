# Standalone Markdown memory engine integration

The engine lives in its own [Git repository](https://github.com/aristath/go-md-memory-engine).
Its history contains only the engine. Clara consumes a pinned Go module through
[tools/go.mod](../tools/go.mod) and its checksums; no engine source, submodule,
Clara history, or local filesystem replacement is copied between repositories.
`npm run memory:build` builds `.bin/memory` with CGO disabled. Go 1.27+ is a build
requirement; runtime operations use asynchronous JSON subprocesses without a
shell. The module version in the manifest is the dependency update boundary.

## Staged selection, with no automatic migration

`memoryStore.backend` accepts `mem0` or `markdown`. Absence means the existing
Mem0 ordinary store and original legacy Markdown writer. The new backend is
not selected by defaults, startup, build, or tests. No migration/import job,
backfill, automatic dual write, source deletion, or production configuration
change is part of this integration. Deployment and activation require the
separately agreed transition plan.

Selecting `markdown` routes both systems through the new engine, using distinct
collections. It does not make old records visible in the new collections. Do not
switch a live instance before deciding which records to carry over, their target
scope and representation, and how to verify the transition.

Ordinary collections use
`~/.clara/users/<configured-memory-scope>/memories/<collection>/`.
The scope and collection reuse the existing `memoryStore.mem0.userId` and
`collectionName` settings and their environment fallbacks. The ordinary scope
therefore remains deliberately separate from the current login profile, as in
the existing backend; this integration does not decide a new ownership policy.

Legacy collections use the requesting user's
`~/.clara/users/<user>/legacy/memory-engine/`. The original
`legacy/memories/` directory is untouched. Model-facing tools accept a collection
name (`normal` or `legacy`), never an arbitrary directory or another legacy user.
Both collections contain authoritative `records/<id>.md` files and disposable
`.memory/` indexes/vector caches. Collections are independent, including their
IDs and references; links do not cross collection boundaries.

### Manual legacy copy

On 2026-10-15, all 40 existing legacy memories were manually copied into the
inactive legacy collection. Record IDs, titles, capture digests, recorded times,
all 37 source references, and the complete Markdown bodies were preserved.
Date descriptions were reviewed individually, retaining unknown dates and calendar
precision. Native validation reported no diagnostics; original file hashes and
the live configuration remained unchanged. The private verification report stays
alongside the user's legacy data, outside this repository.

This copy does not activate the backend or migrate ordinary memories. Captures
continue using the selected old backend until a separate transition is agreed;
any new captures or edits must be accounted for before activation.

## Existing Clara interfaces

[MarkdownMemoryStore](../src/lib/server/memory/markdown.ts) implements the shared
MemoryStore boundary. The existing memory API, web memory screen, ordinary memory
tools, recall injection, duplicate checks and autonomy seed selection use that
adapter when selected. Plain metadata values become typed taxonomy assignments;
objects/null and unsupported compound values stay in `extra.metadata`. Tags stay
separate from the account body. Updates preserve unrelated native typed values,
links, sources and extra data. Full metadata replacement remains an explicit
replacement. Engine hashes protect updates and deletes against intervening edits.

`query_memory_ids` retains its existing JSONB-style string comparison semantics
for compatibility. Its adapter uses indexed tag candidates and bounded batches of
record reads for other predicates and sorting. Use `memory_query` for native
indexed typed comparisons, particularly numeric and uncertain-time queries.
The compatibility ID interface can therefore be more expensive than a native query.
The existing UI's recent-memory count also reads records after indexed discovery.

[Legacy capture](../src/lib/server/legacy/markdown-store.ts) shares the original
metadata validator, operation identity, prepared-input digest, body renderer and
source verification. It preserves original text separately from Clara’s composed
standalone memory, refuses conflicting/edited retries, and does not semantically merge
accounts. The existing blocking playbook returns a durable receipt and absolute
file path. Generated English policy remains in Clara rather than in the generic
Go engine. Legacy date descriptions remain verbatim; unknown dates are explicit,
and provided bounds retain their calendar precision.

## Native tools and model context

Four blocking tools expose the engine's richer contract when the backend is selected:

- `memory_record`: batch reads and ordinary-record create/merge-patch/delete.
  Writes use an expected hash; legacy records are read-only through this tool,
  with verified legacy publication owned by the capture playbook.
- `memory_query`: structured, lexical, semantic or hybrid retrieval, returning
  compact IDs/hashes/excerpts and explicit completeness/uncertainty/diagnostics.
- `memory_vocabulary`: names/revision by default; entries only for an explicitly
  requested taxonomy, with search and pagination.
- `memory_graph`: directed, depth-bounded traversal of links and reference values.

Memory arguments remain literal data rather than receiving filesystem shorthand
expansion. Source references supplied to generic ordinary tools remain caller
metadata; verified legacy capture still resolves and validates actual messages.

Both chat execution and shared tool-enabled LLM loops refresh taxonomy names
before every model request, including after a memory write in the same run.
The context contains names for both collections, not entry lists or complete
memories. Data-only prompts do not receive tool context. Discovery failures are
identified as unavailable, never presented as an empty collection. SOUL is unchanged.

## Embeddings and verification

Embedding configuration reuses Clara's existing embedding settings/environment
fallbacks. Only semantic/hybrid retrieval contacts the embedding service; writes,
names, structured queries, lexical search and graph operations need no model.
Existing automatic ordinary recall requests semantic search. Its existing
deduplication policy remains a Clara policy, not an engine behavior. Explicit
native record creation does no automatic deduplication.

The first semantic call may need substantial cache-building time. Subsequent
calls reuse unchanged document vectors; queries still require query embeddings.
The subprocess can be cancelled and has a default two-minute timeout, with caller
recall timeouts taking precedence. An interrupted mutation can have published its
record before cancellation; inspect its ID before retrying. Engine-reported
fallback to lexical search is explicit in native results and logged by the
compatibility adapter; lexical scores are never treated as cosine similarity.

Integration tests use real locally built Go subprocesses and temporary user homes,
plus a local fake embedding HTTP endpoint. They cover backend selection/defaults,
ordinary CRUD/filtering, native typed records, verbatim originals, verified chat
sources, concurrent retry publication, caller isolation, manual edits, taxonomy
refresh, references, and leaving previous-format files unchanged. They perform
no production migration, model loading, or deployment.

Legacy capture accepts Clara’s completed standalone memory and metadata; saving has no
LLM/SLM generation step. Additional context references are role-labelled and fingerprinted
separately from original testimony. Legacy query excerpts expose the complete standalone
section while native lexical/semantic ranking continues to index the body. See
[personal legacy memories](legacy-memories.md).
