# Standalone Markdown memory engine integration

## sōngyā MCP

Clara also builds the independent [sōngyā engine](https://github.com/aristath/songya)
from the version pinned in `tools/go.mod`. It is a separate stdio MCP server;
the existing memory engine, tools, recall, and background processing continue
unchanged. This registration does not import records or define how Clara should
use sōngyā.

After building Clara, register it on the target host:

```sh
npm run songya:configure
```

This preserves other settings and MCP registrations, and adds `songya` with
the built `.bin/songya-mcp` executable. Its new store defaults to
`~/.clara/memory`, separate from existing memory collections. An explicit store
can be supplied as `npm run songya:configure -- /absolute/path/to/store`;
rerunning without a path retains the registered store. Restart Clara to load the
registration. Its tools appear under the names `mcp__songya__…`.

MCP results retain structured data alongside text summaries, including saved IDs, prose, connections, diagnostics, and continuation offsets.
`save_memory` accepts `text`, optional `time`, and named `entities`/`topics`;
Songya creates or reuses identities and links them automatically. Dedicated
`save_entity`, `save_topic` and `save_story` tools handle the other records.
Clara forwards its stable tool invocation ID in MCP metadata, so retries do
not require a key in model arguments. Discovery states the current user that
Clara supplies automatically.

Memories hold experiences, facts, preferences and growing histories, linked to
all relevant entities. Entities carry brief identifying descriptions. Enrich a
memory with its `id` and `append`; omitted connections stay intact. Find an
entity's connected accounts with `recall_memory({"text":"NAME"})`. It resolves
names and returns prose, event times and surrounding story context in one call.
Follow `next` as `offset` for larger accounts. `read_memory` defaults to prose;
`view:"source"` exposes original metadata. Search, graph and timeline tools remain
available for focused inspection.
Use `search_memory` with `mode:"semantic"` for embedding retrieval of entities
and memories. Songya defaults to `BAAI/bge-m3` at `http://127.0.0.1:18200/v1`;
configure it in the store's `config.json`. `memory_maintenance` with `action:"embed"`
warms the disposable index. Results identify semantic or lexical mode and any
incomplete coverage. See the [Songya embedding configuration](https://github.com/aristath/songya#embeddings).
Explicit `relations` lists replace connections; omission preserves them and `[]`
clears them. Targets accept existing IDs or entity names, resolved within the
same durable write.

sōngyā memories and stories require a `user` field; entities and topics are shared
across users. Clara supplies the current user on sōngyā calls that accept `user`
when no value was supplied. An explicit user or `user:"all"` is preserved; any
caller can select anyone. This is filtering, with no added permissions layer.
New memories/stories default to that user; an explicit `metadata.user`
overrides the default. Existing records keep their user unless explicitly changed.
Splits inherit ownership, and merges inherit it when all sources share a user;
cross-user merges require an explicit output user. Nothing assigns users to old
records or migrates existing memory collections.

## Existing memory integration

This is a developer/operator reference. Clara uses the exact model-facing
operations in [memory](memory.md), without constructing storage documents,
managing indexes, or invoking this binary herself during normal conversation.

Clara consumes the independent [Go memory engine](https://github.com/aristath/go-md-memory-engine)
through a pinned module in [tools/go.mod](../tools/go.mod).
`npm run memory:build` builds `.bin/memory`; Go 1.27+ is a build requirement.
The subprocess boundary is asynchronous JSON, without a shell.

## One collection

Markdown storage is always available. There is no backend selection or opt-in.

All records live in `~/.clara/users/<configured-scope>/memories/<collection>/`.
Scope and collection come from the saved memory settings.
The user must explicitly move records when selecting a different scope or collection.
Markdown files are authoritative; `.memory/` contains disposable indexes and vectors.
Existing IDs and file layouts remain readable. Generated new IDs are SHA-256,
and content edits retain their identity.

The `memory_type` taxonomy is optional and open-ended; no default is assigned.
`kind`, people, activities, topics, tags, typed dates and references retain the
engine’s native meaning. See [memory behavior](memory.md).

## Native tools and model context

`memory_create`, `memory_read`, `memory_update`, `memory_delete`,
`memory_search`, `memory_list`, `memory_vocabulary`, and `memory_graph` operate
on the configured collection and require blocking execution. Writes use the shared durable publication service and internal revision checks.
Memory bodies store literal standalone text without a separate attachment format.

The tool contracts, typed values, record/hash receipts, filters, pagination and
edit examples are documented in [the memory guide](memory.md#everyday-memory).
Native tools use `content` and `metadata`. Lists return complete records and explicit pagination.
Names-only taxonomy context refreshes before each model call; vocabulary entries
are requested explicitly. Discovery failure is reported as unavailable.

Memory and query arguments remain literal data without filesystem shorthand
expansion. The shared API/UI adapter, automatic recall and autonomy seed selection
read compact standalone text without source-chat dependencies. Recall and query hits carry optional category labels. Search ranking still belongs to the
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
printf '%s\n' '{"root":"/absolute/path/to/the/collection","command":"sync","input":{}}' | .bin/memory
printf '%s\n' '{"root":"/absolute/path/to/the/collection","command":"check","input":{}}' | .bin/memory
```

Replace the path with the resolved collection from Settings > Memory or
`GET /api/memory/configuration`, not the parent `memories/` directory. `sync`
updates indexes for detected changes; `check` additionally reparses/verifies file
content. Both can update disposable index/cache files; they are not purely
read-only filesystem inspections. Review returned diagnostics for invalid files,
duplicate IDs, and broken references rather than equating a successful process
exit with complete record coverage. Duplicate IDs exclude all copies from reads.

The same JSON request with `"command":"rebuild"` reconstructs indexes
and discards cached vectors. It does not rewrite the authoritative Markdown
records. Semantic vectors are generated lazily by subsequent semantic/hybrid
searches using the configured provider. A rebuild is not needed after each
normal memory-tool write. Back up records before manual storage maintenance and
use the [storage guide](storage.md) for ownership and backups.

Integration tests use real Go subprocesses, isolated directories, and a fake
embedding endpoint. They verify unified capture, privacy, literal content, durable
retries, concurrent publication, editing, retrieval, and type filtering.

## Body-only memories

The engine supports records with a nonempty body and no title. Clara does not
synthesize titles for these records; the UI uses body previews as needed. Existing
titled records retain their titles. Named records without a body, such as person
nodes, still require a title. Body-only records use the same publication, exact
body storage, optimistic edits, lexical/semantic search and graph mechanisms.
