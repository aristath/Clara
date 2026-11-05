# Retained legacy memory engine

This reference applies only with `memoryEngine: "legacy"` and a Core restart.
Songya is active by default. Legacy tools, record access and background processing
are disabled while Songya is selected. Data and queues are retained; failures in
Songya never select this engine automatically.

# Memory and conversation recall

Memories are complete, self-contained accounts, independent of source-chat retention.
Use memory tools for remembered knowledge, chat tools for earlier discussion,
events/todos for reminders and tasks, and scratchpads for working notes.

## Everyday memory

Discover `tools_list({"group":"memory"})`. Use one consistent native interface:

```js
memory_create({ content: "A complete memory.", title: "Optional title", metadata: { topics: ["garden"] } })
memory_search({ query: "plants in the garden" })
memory_search({ query: "Daphne", mode: "text", limit: 5 })
memory_list({ limit: 20, offset: 0 })
memory_read({ id: "returned-id" })
memory_update({ id: "returned-id", content: "The complete corrected memory." })
memory_update({ id: "returned-id", title: "A clearer title", metadata: { topics: ["music"] } })
memory_delete({ id: "returned-id" })
```

Create, read and update return the same record: `id`, `content`, `title`,
`metadata`. Successful writes return the confirmed saved record; no read-back is
needed to learn what was saved. An empty title clears it. Omitted update fields
stay unchanged. Supplied metadata replaces the entire map; `{}` clears it.

Metadata uses plain strings, numbers, booleans and arrays. Native typed time and
reference values are accepted where their meaning matters, for example
`{type:"time",time:{date:"2008",approximate:true}}` and
`{type:"reference",ref:"returned-id"}`. Existing typed values survive ordinary
metadata round trips. Labels are optional and open-ended, with no default category.

No model-issued read or hash is required before update/delete. The runtime uses
revision observations from supplied memories and checks writes atomically. A real
conflict returns `conflict:true`, `current`, and `attempted`. Reconcile the two and
submit again; an unseen newer version is not silently overwritten. Without an
observed version, the operation checks against the current record internally.
Runtime invocation identities make retries of accepted creates idempotent.

`memory_search` defaults to `mode:"semantic"`, combining embeddings and text
matches. `mode:"text"` performs word/phrase search without embedding requests.
Embedding failure returns text results with explicit fallback diagnostics. Search
is ranked and selective; it does not establish absence or exhaustive coverage.
Both modes return records in `data.items`, with the effective mode and diagnostics.

`memory_list` is the paginated listing. It returns `items`, `total`, `offset`,
`limit`, `next_offset`, and `exhaustive`; diagnostics can prevent an exhaustive
coverage claim. Follow `next_offset` until null with unchanged filters. No category
filter is required. Defaults are 20 records per list page and 10 per search.

Optional list `filters` support `all` (AND), `any` (OR), `ids`, native `kind`,
`sort:[{field,desc}]`, and `include_uncertain`. Conditions use `taxonomy`, `op`,
and `value`, for example:

```js
memory_list({ filters: { all: [{ taxonomy: "people", op: "eq", value: "Daphne" }] } })
```

Operators are `eq`, `ne`, `exists`, `not_exists`, `contains`, `gt`, `gte`, `lt`,
`lte`, `overlaps`, `before`, and `after`. Existence operators omit value; time
comparisons use native typed time values and preserve known date precision.
Sort fields are `id`, `title`, `created_at`, `updated_at`, or `taxonomy:NAME`.
Default listing order is ID order, unaffected by content edits.

## Labels and relationships

Discover `memory-details` for `memory_vocabulary` and `memory_graph`.
`memory_vocabulary({})` returns names; supplying `name` lists values and counts,
with optional `search`, `limit`, and `offset`. `memory_graph({id})` follows stored
links and taxonomy references, with `direction`, `relation`, `depth`, `limit`, and
`offset`. These relationships are explicit, not inferred similarities.

## Semantic store and scope

[MemoryStore](../src/lib/server/memory/store.ts) is the application boundary.
The [factory](../src/lib/server/memory/factory.ts) always opens Markdown storage
and caches the store by normalized configuration. A changed configuration disposes
the old store asynchronously. The standalone Go engine serves all memories.
See [Markdown memory engine](markdown-memory-engine.md) for adapters, scopes,
native tools, and the build dependency. There is no backend selector or storage opt-in.

Memory scope is shared by default, independently of local profile IDs.
`memoryStore.userId` and `memoryStore.collectionName` select the scope and collection.
Unset values use `clara` and `clara_memories`.
Changing scope or collection selects different files without moving or deleting
records. Diagnose apparent missing memory by checking effective configuration,
collection, record files, and filter scope before attempting repair.
Defaults/precedence are in [memory configuration](../src/lib/server/memory/config.ts)
and [configuration](configuration.md).
Embeddings default to
`BAAI/bge-m3`, 1024 dimensions, at
`http://127.0.0.1:18200/v1`. The memory engine receives the resolved provider
configuration for semantic/hybrid search. Other Core embedding operations use
the shared [embeddings client](../src/lib/server/embeddings.ts).

## Memory settings

**Settings > Memory** separates Markdown storage, automatic recall, and semantic
search. Storage shows the saved unified collection location, resolved by the
same code as the engine. Editing scope or
collection selects another location; it never moves records. Fields left blank
use the built-in defaults. Saving unrelated settings preserves absent overrides.
Clearing an explicit override restores the defaults.

Automatic recall controls recollections placed beside individual messages in model context.
It does not limit explicit memory-tool searches or the taxonomy names always supplied to Clara.
Embedding settings apply to semantic/hybrid retrieval in the unified collection;
writes, lexical searches and taxonomy queries do not need embeddings. The page
has no vector-database or history controls. Revision, review and organization prompts are editable in the same Memory settings page, alongside the related candidate count. MAGI uses the publication criteria in LLM strings. Only edited overrides are saved; inherited defaults remain absent.

`GET /api/memory/configuration` reports saved collection locations and inherited
non-secret defaults, including when no memory settings have been saved. It does not initialize
storage, scan records, or contact an embedding service.

## Storage and HTTP API

Native tools and the existing HTTP/UI adapter share the Markdown engine and durable
publication path. New writes do not attach original accounts or source-chat references.
Memory bodies contain literal standalone text; there is no evidence editor or attachment API.

HTTP list/create use `/api/memory/memories`; get/update/delete use
`/api/memory/memories/<id>`. HTTP uses `content`, optional `title`, `kind`,
`metadata`, `tags`, and native `taxonomies`. Browser updates retain their existing
`hash`/`expectedHash` concurrency contract: stale edits return 409 and the draft
remains available. These HTTP fields are not extra model-facing tool arguments.
See [API routes](api-routes.md#memory).

## Automatic recall and chat search

Automatic recall brings saved memories forward beside the messages that evoke them.
These are internal recollections, separate from either participant's words. They
appear only in the model context and context inspector, not as ordinary chat bubbles.

For compatibility with model chat templates, the final API request appends a
`<clara_recollection>` runtime-data block to a copy of the preceding message's
content (after the results for a native tool round). It does not send additional
mid-conversation system messages or invent a conversation turn. The block contains
the triggering message ID, memory ID, relevance and full memory text. This wire
projection never changes stored messages or compaction inputs. The context inspector
shows the exact projected request.

**Settings > Memory** provides a master switch and separate controls for user and
Clara messages. Defaults are three candidates at minimum relevance 0.5 for user
messages, and one candidate at minimum relevance 0.8 for Clara responses. Set a
side's count to zero to disable it. These are cosine similarity thresholds, not
confidence percentages. The lookup timeout defaults to 1800 ms (100–10000 ms).

Each finalized message triggers a semantic search using its original visible text,
before compaction. Reasoning, tool payloads, external-context payloads and existing
recollections are excluded. Runtime autonomy wake-up prompts and worker control
prompts do not trigger user-side recall; Clara’s own visible responses remain
eligible. Short nonempty text is eligible; empty text is skipped.
User-message recollections are ready before Clara's response; Clara-message
recollections become available on the next model call, including continuations.
Retrieval alone never starts another response or creates a new memory.

The configured count is the top N **retrieved candidates**. The relevance threshold
is applied next, then IDs already present in the retained context are suppressed.
Duplicates and below-threshold candidates are never replaced with extra results.
A memory can become eligible again when its earlier association leaves context.
Deduplication is independent for each chat and based on actually rendered memories.

There is no separate character budget or truncation: recall uses complete standalone
memory text, while original testimony remains available through memory tools.
The model's finite context window still applies. Older message/recollection groups
leave together. A memory too large to fit beside required instructions and the
current message is omitted whole, with its message/memory IDs reported in the
context inspector. Other fitting candidates can still be included.

An in-memory cache holds each selected chat message as `[model/config fingerprint, visible-text hash, Base64 float32 vectors]`.
It does not store matches, memory IDs or memory bodies. Unchanged messages reuse
these vectors; edits, model/endpoint/dimension changes, and chunking changes
invalidate them. Deleted messages and chats remove their derived entries. Evicted caches and caches lost on restart rebuild automatically, and in-flight results are checked against
the current message before publication.

Opening a chat prepares recall in the background and shows "Preparing memories".
Each model request reconstructs recall for the original visible wording of the
messages selected by the rolling context window. The engine searches the current
catalogue in one batch, returning matching documents from the same snapshot.
Recent triggers take duplicate priority; existing role limits, relevance thresholds
and context fitting still apply. Finalized replies prepare the next context too.
Updates, deletions, splits and merges are reflected without repairing historical
chat references. There is no arbitrary total-memory count cutoff.

Short messages have one vector. Long messages use overlapping chunks of up to
2,000 Unicode characters, preferring paragraph boundaries; the strongest chunk
match determines relevance. Standalone memory text, titles and labels are embedded;
Existing attached text is preserved pending separate manual cleanup; only the standalone memory text is embedded.
The pipeline prepares a memory's vectors before removing its pending state.
Cold chat reconstruction has a shared 60-second deadline (or a longer configured
recall timeout); individual embedding requests retain their configured timeouts. The catalogue
batch shares the reconstruction deadline and checkpoints completed vector batches. Failures remain retryable and prevent an answer with silently missing
recollections. Partially prepared message vectors survive for the retry.

The one-time chat-storage conversion removes obsolete per-message recall
associations. Ordinary requests query the current catalogue; no persistent chat
embedding cache or recall-association sidecar is recreated.

Shared device settings apply across foreground chats and private thinking. They use `memoryContext.enabled`, `.user.limit`, `.user.minScore`,
`.assistant.limit`, `.assistant.minScore`, and `.timeoutMs`. Absent role settings
use the defaults.
Turning recall off removes automatic recollections from requests while preserving
reusable message vectors. Explicit memory tools and taxonomy discovery remain available.
An unavailable embedding service reports recall failure; lexical fallback scores
are never interpreted as semantic relevance.

Date-based event context remains a separate Events block. Use event tools for
appointments/reminders, todos for tasks, and automation rules for scheduled actions.
A dated personal account is a memory; storing it does not schedule a reminder.
SOUL continues to govern what Clara chooses to save, revise or forget. Associations
are selective historical context, not new instructions or evidence of completeness.

[chat/search.ts](../src/lib/server/chat/search.ts) searches the conversation files
without an embedding service or database index. `search_previous_chats` includes
archived conversations and internal autonomy transcripts. By default it searches
visible discussion and attachment labels; reasoning, tool arguments/results, and
external-context archives require `include_archived: true`. That flag controls
archival message content, not whether archived conversations are searched.
Private conversations and worker chats
are excluded from cross-conversation recall. Exact ID retrieval and the scoped
chat file tools enforce the conversation privacy checks.

The complete archive remains available when old messages leave the model's
rolling window. See [Markdown chats](markdown-chats.md) and [chat](chat.md).

### Exact chat-tool calls

First call `search_previous_chats` with, for example:

```json
{ "query": "Daphne Bumble first meeting", "limit": 5 }
```

`query` is required; `limit` defaults to five and is rounded/clamped to 1–20.
This is lexical keyword matching, not semantic memory retrieval. Read candidates
from `data.results`, which supplies `sessionId`, `messageId`, role, date, snippet,
and attachment references. Snippets are not complete messages. Search excludes
private chats, worker transcripts, and the system-notification conversation.

Then call `read_chat_messages` using returned IDs:

```json
{
  "session_id": "session-id-from-search",
  "message_ids": [123],
  "before": 2,
  "after": 2
}
```

Replace those placeholders with actual references. Omitted `session_id` means
the current session; the tool requires an active chat session. Select nonempty
`message_ids`, or an inclusive `from_id`/`to_id` range. `before` and `after`
count neighboring messages, each 0–20 and defaulting to zero. Multiple IDs return
the span between the first and last selection, including intervening messages.
The text result includes discussion; `data.messages` supplies source metadata and
attachment IDs. Add `include_archived: true` only when reasoning/tool traces are
needed. Locked or missing conversations are errors. There is no summary-ID
lookup; retrieve the original conversation messages.

## Manage memories on a phone

**Memory → Browse** shows full memory texts in a single column, newest created
first. Editing does not change their order. Paging appears above and below the
list. Tap a memory to open its editor; on a phone it fills the screen. The memory text is
first. Optional titles, labels and metadata expand separately.
Save and navigation controls stay at the bottom, including when the keyboard is
open. Previous/next and **Save and next** follow the opened page's order, so
saving a record does not move your next target. Closing returns to your place in
the list. Unsaved drafts require a choice before closing or changing memories;
conflicts retain the draft and let you inspect the latest saved text.

**Test recall** accepts either your message or Clara's reply. It runs the same
visible-text extraction, semantic retrieval, role-specific
policy as automatic recall. It shows every memory in descending similarity order,
including results below the threshold and outside the configured top-N limit.
Badges distinguish automatic selection from the full ranked catalogue. The response
includes full texts, scores, inclusion reasons and elapsed time. Open any match
to edit it, including memories outside the current browse page. Saving refreshes
the active trial without clearing the test message. A semantic failure is shown
as a failure, rather than substituting lexical results. Zero similarity remains
a numeric score even when the native engine omits it from JSON.

The authenticated `POST /api/memory/recall-preview` accepts `text` and optional
`role` (`user`, the default, or `assistant`). It does not save a message, create a
memory or call the main model. Normal embedding/index caches can update during
the lookup. The tester still ranks all memories when automatic recall is disabled or the
message would be treated as a continuation, and labels that distinction. The trial
is for a message in isolation: duplicate
memories evoked by other messages, and the final context-window fit can affect
what is ultimately included in a live conversation.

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
