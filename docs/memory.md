# Semantic memory and conversation recall

Clara separates semantic knowledge, dated events, raw conversations, and temporary
scratchpad work. Each has its own owner and retrieval path.

## Semantic store and scope

[MemoryStore](../src/lib/server/memory/store.ts) is the application boundary.
The [factory](../src/lib/server/memory/factory.ts) requires an explicitly selected
`memoryStore.backend: "markdown"` and caches the store by normalized configuration.
A changed configuration disposes the old store asynchronously. The standalone Go
engine serves all memories. See [Markdown memory
engine](markdown-memory-engine.md) for adapters, scopes, native tools, and the build dependency.

Mem0 and unspecified backend settings remain readable for configuration recovery,
but memory operations return a setup error instead of falling back to Mem0.
Select **Markdown files** in **Settings > Memory** to enable storage. Selecting a
backend does not import, migrate or modify existing records.

That memory scope is shared by default, independently of local profile IDs.
Changing `memoryStore.mem0.userId` or the collection can make a different subset
visible without deleting the original records. Diagnose apparent missing memory
by checking effective configuration, collection, record files, and filter scope
before attempting repair. Defaults/precedence are in
[Mem0 config](../src/lib/server/memory/mem0/config.ts) and [configuration](configuration.md).
Embeddings default to
`ibm-granite/granite-embedding-311m-multilingual-r2`, 768 dimensions, at
`http://127.0.0.1:18200/v1`. All Core retrieval/indexing paths use the shared
[embeddings client](../src/lib/server/embeddings.ts).

## Memory settings

**Settings > Memory** separates Markdown storage, automatic recall, and semantic
search. Storage shows the saved unified collection location, resolved by the
same code as the engine. Editing scope or
collection selects another location; it never moves records. Fields left blank
inherit server configuration. Saving unrelated settings preserves absent overrides.
Clearing an explicit override restores environment/default resolution.

Automatic recall controls memories injected into chat context, not
explicit memory-tool searches or the taxonomy names always supplied to Clara.
Embedding settings apply to semantic/hybrid retrieval in the unified collection;
writes, lexical searches and taxonomy queries do not need embeddings. The page
has no vector-database, history, inference, or deduplication controls. Existing
configuration keys remain readable for compatibility and are not reconstructed
by the form.

`GET /api/memory/configuration` reports saved collection locations and inherited
non-secret defaults, including before backend selection. It does not initialize
storage, scan records, or contact an embedding service.

## Storing and querying

The model-facing interface is `memory_record`, `memory_query`,
`memory_vocabulary`, and `memory_graph`. These tools require the selected Markdown
backend and wait for completion; asynchronous overrides are rejected. See
[the tool reference](tools.md#memory-tools).

Creation saves a new record directly without semantic deduplication. Explicit
patches and deletes require the hash of the version Clara read. Generic writes
use the shared memory service, which also supports optional original accounts and
checks access to selected chat references.

Queries default to 50 candidates per page (maximum 50). Results distinguish the
returned page count from the total matching count and place navigation metadata
before candidates. Continue with `query.offset=next_offset`, keeping mode, filters and limit unchanged. Null ends the listing; earlier offsets revisit
previous pages. Complete records are read separately by selected IDs.

Shared storage APIs and internal callers use the same adapter, including their
explicit deduplication policy where requested.

HTTP `/api/memory` supports list/create/read/update/delete, dedup-store,
reinforcement, and stats. `content` or `memory` supplies text; optional `tags`
and `metadata` are not folded into prose. GET responses include `hash`; PATCH
requires that value as `expectedHash` from the version the caller read. A stale
write returns HTTP 409 and does not change the record. The UI retains its draft
until the user explicitly loads the latest version. PATCH can replace supplied
metadata. GET list accepts query/pagination and exact metadata/tag filters; `kind`
filters the native record kind, consistently with `memory_query`. Handler contracts
are linked in [the API inventory](api-routes.md#memory).

## Automatic recall and chat search

Optional `memoryContext` controls semantic context injection under Relevant Memory,
including limit, minimum score, character budget, and timeout. Date-based event
context is a separate Events block. Store reminders and date-range facts through
[event tools](events-todos.md), not semantic memory.

[chat/search.ts](../src/lib/server/chat/search.ts) searches the conversation files
without an embedding service or database index. `search_previous_chats` includes
archived and internal autonomy transcripts and searches text, reasoning, tool
arguments/results and attachment labels. Private conversations and worker chats
are excluded from cross-conversation recall. Exact ID retrieval and the scoped
chat file tools enforce the conversation privacy checks.

The complete archive remains available when old messages leave the model's
rolling window. See [Markdown chats](markdown-chats.md) and [chat](chat.md).

## Temporary work and provenance

Scratchpads are temporary drafts, not a memory backend. Keep externally sourced
facts distinguishable from user facts and model inference through metadata and
source references. Phone records retain explicit untrusted provenance; metadata
is evidence, not permission to perform a device action.

Changing a semantic-memory embedding model or dimensions is an index/data
operation. Conversation recall does not require embeddings. Back up PostgreSQL and
private conversation files according to [storage](storage.md).

## One memory store with open taxonomies

All records use the configured scope and collection. `memory_type` is optional and
extensible, independent of `kind`; it is neither an enum nor an access policy.
Clara uses `user-history` for personal accounts, can add other useful labels,
and can leave a memory unlabelled. No default category is assigned. SOUL owns the
editable decision rules for saving, retrieving, updating and categorizing.

Clara composes standalone memory text from the discussion. `memory_record` saves
it directly. Optional `source_messages`, `context_messages` and `original_account`
attach evidence to any memory; memory reads expose originals separately from the
standalone text. All memories, labels and evidence can be revised. Summary edits
keep evidence by default; explicit evidence replacement and clearing are supported.
See [personal accounts](user-history.md).

Generated IDs and filenames use SHA-256 over a user-scoped operation identity.
An optional `operation_id` makes identical create retries durable. Existing record
IDs remain valid independently of filenames. Automatic recall, UI content and
autonomy seeds use standalone text, with optional categories included in recall.
The UI provides original accounts and source-message access, optional category
labels and explicit evidence editing. Native dates, references and multi-valued
taxonomies survive an API/UI metadata round trip.
