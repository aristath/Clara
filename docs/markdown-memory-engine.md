# Standalone Markdown memory engine integration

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
presented as cosine similarity. Writes never run an LLM or SLM.

Integration tests use real Go subprocesses, isolated directories, and a fake
embedding endpoint. They verify unified capture, privacy, original text, durable
retries, concurrent publication, editing, retrieval, and type filtering.
