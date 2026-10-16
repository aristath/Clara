# Semantic memory and conversation recall

Clara separates semantic knowledge, dated events, raw conversations, and temporary
scratchpad work. Each has its own owner and retrieval path.

## Semantic store and scope

[MemoryStore](../src/lib/server/memory/store.ts) is the application boundary.
The default [factory](../src/lib/server/memory/factory.ts) instantiates Mem0 and
caches it by normalized configuration; a changed configuration disposes the old
store asynchronously. Default storage is PostgreSQL/pgvector, collection and
database `clara_memories`, memory `user_id` `clara`.

An explicitly selected `memoryStore.backend: "markdown"` uses the standalone Go
engine for both ordinary memory and legacy capture. It is staged, not the default;
no records are imported automatically and activation/deployment await a separate
transition plan. See [Markdown memory engine](markdown-memory-engine.md) for its
adapters, scopes, native tools, and build dependency.

That memory scope is shared by default, independently of local profile IDs.
Changing `memoryStore.mem0.userId` or the collection can make a different subset
visible without deleting the original records. Diagnose apparent missing memory
by checking effective configuration, collection, backing rows, and filter scope
before attempting repair. Defaults/precedence are in
[Mem0 config](../src/lib/server/memory/mem0/config.ts) and [configuration](configuration.md).
Inference defaults off and Mem0 history defaults disabled. Embeddings default to
`ibm-granite/granite-embedding-311m-multilingual-r2`, 768 dimensions, at
`http://127.0.0.1:18200/v1`. All Core retrieval/indexing paths use the shared
[embeddings client](../src/lib/server/embeddings.ts).

## Storing and querying

Tools are `remember_memory`, `search_memories`, `list_memories`,
`query_memory_ids`, `update_memory`, and `delete_memory`. Content, tags, and
metadata remain separate fields. Deduplication scopes stable metadata such as
domain/subject independently from the metadata saved with a memory. Reinforcement
updates an existing match rather than creating duplicate knowledge.

`list_memories` returns up to 50 full records per page (default 50). The summary
and leading result fields distinguish `returned` from the total matching count.
Continue with `offset=next_offset`, keeping the same filters and limit; a null
`next_offset` ends the listing. Supply an earlier offset to revisit a page.
Page sizes outside 1–50 and invalid offsets are rejected.

`query_memory_ids` is a deterministic parameterized JSONB index query that returns
only an array of IDs. It supports text fields, tag inclusion/exclusion, structured
where operators, date bounds, sort, limit, and offset. See [the tool reference](tools.md#memory-tools).
It specifically depends on the pgvector/Postgres payload contract, unlike the
abstract semantic search API.

HTTP `/api/memory` supports list/create/read/update/delete, dedup-store,
reinforcement, and stats. `content` or `memory` supplies text; optional `tags`
and `metadata` are not folded into prose. PATCH can replace supplied metadata.
GET list accepts query/pagination and exact metadata/tag filters. Handler contracts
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
