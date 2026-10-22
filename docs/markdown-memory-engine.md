# Standalone Markdown memory engine integration

This is a developer/operator reference. Clara uses the exact model-facing
operations in [memory](memory.md), without constructing storage documents,
managing indexes, or invoking this binary herself during normal conversation.

Clara consumes the independent [Go memory engine](https://github.com/aristath/go-md-memory-engine)
through a pinned module in [tools/go.mod](../tools/go.mod).
`npm run memory:build` builds `.bin/memory`; Go 1.27+ is a build requirement.
The subprocess boundary is asynchronous JSON, without a shell.

## One collection

Select `memoryStore.backend: "markdown"` in Settings > Memory.
Selecting a backend never imports, copies or migrates data automatically.

All records live in `~/.clara/users/<configured-scope>/memories/<collection>/`.
Scope and collection retain the existing settings and environment precedence.
The user must explicitly move records when selecting a different scope or collection.
Markdown files are authoritative; `.memory/` contains disposable indexes and vectors.
Existing IDs and file layouts remain readable. Generated new IDs are SHA-256,
and content edits retain their identity.

The `memory_type` taxonomy is optional and open-ended; no default is assigned.
`kind`, people, activities, topics, tags, typed dates and references retain the
engine’s native meaning. See [memory behavior](memory.md) and [user-history](user-history.md).

## Native tools and model context

`memory_record`, `memory_query`, `memory_vocabulary`, and `memory_graph` operate
on the configured collection and require blocking execution. Generic record
writes use the shared publication service, including optional selected chat-source
capture for any memory and hash-protected edits. Summary edits retain attachments;
explicit evidence edits can replace or clear them. Taxonomies impose no edit restrictions.
Standalone text boundaries are explicit in newly written capture documents, so
headings inside memory text cannot be interpreted as evidence delimiters. Existing
documents remain readable without a rewrite until edited.

The tool contracts, typed values, record/hash receipts, filters, pagination and
edit examples are documented in [the memory guide](memory.md#choosing-a-memory-operation).
The HTTP/UI adapter uses its documented `content`/`metadata` shape; do not pass
that shape to the native `memory_record` tool, which takes `record.body` and
`record.taxonomies`.

Queries default to 50 candidates, maximum 50 per page, and return counts and
`next_offset` before candidates. Read full records separately by selected IDs.
Names-only taxonomy context refreshes before each model call; vocabulary entries
are requested explicitly. Discovery failure is reported as unavailable.

Memory and query arguments remain literal data without filesystem shorthand
expansion. The shared API/UI adapter, automatic recall and autonomy seed selection
read compact standalone text while complete records keep
original accounts and contextual evidence. Recall and query hits carry optional category labels. Search ranking still belongs to the
engine and can match original testimony.

## Embeddings and verification

Only semantic/hybrid search uses the configured embedding service. Storage,
structured queries, lexical search, vocabulary and graph operations need no model.
Changed or missing vectors rebuild lazily; repeat semantic queries reuse the cache.
A provider failure reports explicit lexical fallback. Lexical scores are never
presented as cosine similarity. Writes never run an LLM or subconscious model.

## Index maintenance

Normal tool operations synchronize changed Markdown files automatically. After
external file edits or moves, an operator can explicitly check the configured
collection from the repository root:

```sh
.bin/memory -root /absolute/path/to/the/collection sync
.bin/memory -root /absolute/path/to/the/collection check
```

Replace the path with the resolved collection from Settings > Memory or
`GET /api/memory/configuration`, not the parent `memories/` directory. `sync`
updates indexes for detected changes; `check` additionally reparses/verifies file
content. Both can update disposable index/cache files; they are not purely
read-only filesystem inspections. Review returned diagnostics for invalid files,
duplicate IDs, and broken references rather than equating a successful process
exit with complete record coverage. Duplicate IDs exclude all copies from reads.

`.bin/memory -root /absolute/path/to/the/collection rebuild` reconstructs indexes
and discards cached vectors. It does not rewrite the authoritative Markdown
records. Semantic vectors are generated lazily by subsequent semantic/hybrid
searches using the configured provider. A rebuild is not needed after each
normal memory-tool write. Back up records before manual storage maintenance and
use the [storage guide](storage.md) for ownership and backups.

Integration tests use real Go subprocesses, isolated directories, and a fake
embedding endpoint. They verify unified capture, privacy, original text, durable
retries, concurrent publication, editing, retrieval, and type filtering.

## Body-only memories

The engine supports records with a nonempty body and no title. Clara does not
synthesize titles for these records; the UI uses body previews as needed. Existing
titled records retain their titles. Named records without a body, such as person
nodes, still require a title. Body-only records use the same publication, exact
body storage, optimistic edits, lexical/semantic search and graph mechanisms.
