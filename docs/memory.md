# Memory and conversation recall

Clara has one memory system for remembered facts and personal accounts, with open
taxonomies for categorization. Use memory tools to find, read, create, revise,
or delete a memory. Use chat search for what was actually said in a conversation,
Events/Todos for appointments and reminders, and conversation memory/scratchpads
for working state. Those are separate purposes, not separate types of memory.

## Everyday memory

Save a new memory with `<remember>A complete memory.</remember>` in a response.
Add `hidden="true"` to save without displaying the passage. The completed result
confirms the save; a pending or unknown result requires inspection, not another save.
During normal conversation and original-message backfill, the harness attaches
relevant original user wording automatically. Private thoughts remain separate
from user testimony. Preserve names, feelings, uncertainty and later corrections.

Discover `tools_list({"group":"memory"})` for these ordinary operations:

- `memory_search({"text":"the blue shirt"})` returns matching complete summaries.
- `memory_read({"id":"returned-id"})` returns the summary and original accounts.
  `memory_read()` reads back the single confirmed save in the current response;
  missing or ambiguous saves require an explicit ID. Claims alone never supply one.
- `memory_update({"id":"returned-id","text":"The corrected complete memory."})`
  revises it, preserving earlier evidence and attaching the current correction.
- `memory_delete({"id":"returned-id"})` removes that memory.

Read or search before changing a record. The harness remembers its revision and
rejects a stale edit; reread it before trying again. No revision parameter is
needed. Search is selective and may report degraded retrieval; it does not prove
that every relevant memory was found. When asked to verify a save, read its
returned ID and check the stored content before advancing.

For conversation evidence, use `search_previous_chats` and `read_chat_messages`.
To traverse original user messages, call `next_chat_message`, optionally selecting
`session_id` on the first call. Its bookmark survives restart, pages long messages,
and stays within the selected history while the live conversation grows.
Reading does not prove a message has been audited or remembered.

## Advanced records and relationships

The `memory-details` group retains structured records, exhaustive filters,
metadata, taxonomy vocabulary and graph operations. Existing integrations and
inline recipes retain these contracts. Ordinary capture and corrections use the
simpler path above. Advanced operations still require their explicit integrity
parameters and do not infer missing write content.

### Find candidates with `memory_query`

`mode` defaults to `"structured"`. Use structured filters for an exact category,
person, date, kind or set of IDs. Use `"lexical"` for wording, `"semantic"` for
meaning, or `"hybrid"` for both. Those three search modes require `query.text`.

```json
{
  "mode": "hybrid",
  "query": {
    "text": "How Aristeidis first met Daphne",
    "all": [{ "taxonomy": "memory_type", "op": "eq", "value": { "type": "text", "text": "user-history" } }],
    "limit": 10,
    "offset": 0
  }
}
```

`query` accepts `all` (every filter), `any` (at least one of those filters),
`ids`, native `kind`, optional `text`, `include_uncertain`, `sort`, `limit`, and
`offset`. Filters contain `taxonomy`, `op`, and, when needed, a typed `value`.
Supported operators are `eq`, `ne`, `exists`, `not_exists`, `contains`, `gt`,
`gte`, `lt`, `lte`, `overlaps`, `before`, and `after`. Choose an operator suited
to the value type: temporal comparisons use a typed time value, not a prose date.
`exists`/`not_exists` do not require a value. Use vocabulary entries to discover
stored labels instead of guessing their spelling.

Sort entries have `field` and optional `desc`, for example
`"sort": [{"field":"updated_at","desc":true}]`. Built-in sort fields include
`id`, `title`, `created_at`, and `updated_at`; taxonomy sorting uses the engine's
`taxonomy:<name>` field syntax. Omit `include_uncertain` to exclude uncertain
temporal matches, or set it true when intentionally including them.

Results put pagination under `data`: `total`, `returned`, `offset`, `limit`,
`next_offset`, and `items`. Each candidate includes its `id`, title, `hash`, and
standalone `excerpt`; category assignments appear as `memory_types` when available.
`mode`, `exhaustive`, `diagnostics`, or `degraded` describe how the search ran.
Check them before making a completeness claim. An embedding failure can produce
lexical fallback; its score is not a semantic similarity value.

### Read, create, patch, or delete with `memory_record`

Read one or several full records:

```json
{ "action": "read", "ids": ["record-id-from-query"] }
```

Results are under `data.items`; each item has a `record`, `hash`, and path.
`record.body` is the standalone memory; `original_accounts` exposes attached
originals separately. Check any `missing` IDs or diagnostics. IDs in these
examples are placeholders to replace with returned IDs.

Create a record:

```json
{
  "action": "create",
  "record": {
    "body": "Aristeidis prefers his morning coffee without sugar.",
    "taxonomies": { "people": [{ "type": "text", "text": "Aristeidis" }] }
  }
}
```

`body` is the standalone text Clara writes. A title is not required or generated.
An optional `record.title` must be single-line and at most 256 bytes when nonempty;
an empty title clears it on edit. Existing titled memories remain supported.
Optional fields are `id`, `kind`, `taxonomies`,
`links`, `sources`, and `extra`. Prefer generated IDs. `kind` is an optional native
record field; `memory_type` is an optional taxonomy, not a required two-value enum.
No memory category is added automatically. Creation returns an ID/path/hash
receipt. New captures enter [background consolidation](memory-consolidation.md); Clara does not manage that pipeline.

Typed taxonomy values use `{"type":"text","text":"..."}`,
`{"type":"number","number":3}`, `{"type":"boolean","boolean":true}`,
`{"type":"reference","ref":"record-id"}`, or
`{"type":"list","items":[...typed values...]}`. Dates use
`{"type":"time","time":{"date":"2008","approximate":true}}`; time also
supports `start`/`end` ranges, open bounds, `unknown`, and `description`.
Keep known date precision (`YYYY`, `YYYY-MM`, or `YYYY-MM-DD`) rather than inventing
a day. Taxonomies map names to arrays of these values. Explicit links use
`{"relation":"...","target":"record-id"}`. `sources` and `extra` hold structured
provenance; use the source-message arguments for validated chat evidence.

Patch one record with the hash from its read result:

```json
{
  "action": "patch",
  "ids": ["record-id-from-read"],
  "expected_hash": "hash-from-that-read",
  "record": { "body": "Aristeidis prefers morning coffee without sugar, usually with milk." }
}
```

Only supplied fields change. Objects merge recursively, arrays replace the
supplied array, and null removes the supplied field/key. For example,
`"taxonomies":{"memory_type":null}` removes that assignment while retaining
other taxonomies. Body-only edits preserve original accounts and sources;
explicit evidence arguments replace them as explained in [personal accounts](user-history.md).
`id` is not a patchable field.

Delete one record with
`{"action":"delete","ids":["record-id-from-read"],"expected_hash":"hash-from-that-read"}`.
Patch/delete require exactly one ID. A hash conflict means reread and reconcile;
do not substitute a newer hash without reconsidering the edit.

Optional `operation_id` on creation makes identical retries reuse their saved
receipt. Reuse it only for exactly the same operation, and do not also set
`record.id`. For uncertain tool outcomes, inspect the accepted tool job before
submitting another create.

### Discover labels and relationships

`memory_vocabulary({})` returns taxonomy names. To list values and record counts,
call `memory_vocabulary({"name":"people","limit":20,"offset":0})`; optional
`search` narrows values. Follow `data.next_offset` with the same arguments.
Default/zero `limit` uses 20 for vocabulary and graph pages; offsets must be
nonnegative. Counts refer to records containing each value, not duplicate
occurrences within one record.

`memory_graph({"id":"record-id","direction":"both","depth":1,"limit":20})`
traverses links and taxonomy references. `direction` is `both` (default),
`incoming`, or `outgoing`; optional `relation` selects a relationship label.
Default/zero `depth` means one hop. Results contain `nodes`, `edges`, `total`,
and optional `next_offset`/diagnostics; unresolved targets remain marked on
edges. This follows stored relationships, not inferred semantic similarities.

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
The current configuration keys for that scope and collection are
`memoryStore.mem0.userId` and `memoryStore.mem0.collectionName`; their retained
`mem0` namespace does not select a second memory system. Saved nonblank values
take precedence over `MEM0_USER_ID`/`MEM0_COLLECTION`, then defaults `clara` and
`clara_memories`. Changing scope or collection can make a different subset
visible without deleting the original records. Diagnose apparent missing memory
by checking effective configuration, collection, record files, and filter scope
before attempting repair. Defaults/precedence are in
[Mem0 config](../src/lib/server/memory/mem0/config.ts) and [configuration](configuration.md).
Embeddings default to
`ibm-granite/granite-embedding-311m-multilingual-r2`, 768 dimensions, at
`http://127.0.0.1:18200/v1`. The memory engine receives the resolved provider
configuration for semantic/hybrid search. Other Core embedding operations use
the shared [embeddings client](../src/lib/server/embeddings.ts).

## Memory settings

**Settings > Memory** separates Markdown storage, automatic recall, and semantic
search. Storage shows the saved unified collection location, resolved by the
same code as the engine. Editing scope or
collection selects another location; it never moves records. Fields left blank
inherit server configuration. Saving unrelated settings preserves absent overrides.
Clearing an explicit override restores environment/default resolution.

Automatic recall controls recollections placed beside individual messages in model context.
It does not limit explicit memory-tool searches or the taxonomy names always supplied to Clara.
Embedding settings apply to semantic/hybrid retrieval in the unified collection;
writes, lexical searches and taxonomy queries do not need embeddings. The page
has no vector-database or history controls. The consolidation prompt is editable in the same Memory settings page. Existing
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

Creation saves a new record durably and queues background consolidation. Explicit
patches and deletes require the hash of the version Clara read. Generic writes
use the shared memory service, which also supports optional original accounts and
checks access to selected chat references.

Queries default to 50 candidates per page (maximum 50). Results distinguish the
returned page count from the total matching count and place navigation metadata
before candidates. Continue with `query.offset=next_offset`, keeping mode, filters and limit unchanged. Null ends the listing; earlier offsets revisit
previous pages. Complete records are read separately by selected IDs.

Shared storage APIs and internal callers use the same adapter. The compatibility
`dedup-store` route stores Markdown captures immediately and delegates comparison
to the background pipeline, rather than dropping them by a similarity threshold.

The HTTP interfaces are `GET`/`POST /api/memory/memories` for list/create and
`GET`/`PATCH`/`DELETE /api/memory/memories/<id>` for a specific record, plus
`POST /api/memory/dedup-store`, `POST /api/memory/memories/<id>/reinforce`, and
`GET /api/memory/stats`. These are API routes, not model-facing tool names.
`content` or `memory` supplies text; optional `tags`
and `metadata` are not folded into prose. GET responses include `hash`; PATCH
requires that value as `expectedHash` from the version the caller read. A stale
write returns HTTP 409 and does not change the record. The UI retains its draft
until the user explicitly loads the latest version. PATCH can replace supplied
metadata. GET list accepts query/pagination and exact metadata/tag filters; `kind`
filters the native record kind, consistently with `memory_query`. Handler contracts
are linked in [the API inventory](api-routes.md#memory).
HTTP list defaults to 25 items (1–100), independently of the native tool's
50-candidate maximum. The HTTP DELETE adapter reads the current record hash
internally; the model-facing `memory_record` delete requires `expected_hash`
from Clara's explicit read.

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

The chat's `<conversation-id>.embeddings.json` sidecar caches each selected
message as `[model/config fingerprint, visible-text hash, Base64 float32 vectors]`.
It does not store matches, memory IDs or memory bodies. Unchanged messages reuse
these vectors; edits, model/endpoint/dimension changes, and chunking changes
invalidate them. Deleted messages and chats remove their derived entries. Corrupt
or missing caches rebuild automatically, and in-flight results are checked against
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
verbatim original accounts remain evidence and are excluded from semantic content.
The pipeline prepares a memory's vectors before removing its pending state.
Cold chat reconstruction has a shared 60-second deadline (or a longer configured
recall timeout); individual embedding requests retain their configured timeouts. The catalogue
batch shares the reconstruction deadline and checkpoints completed vector batches. Failures remain retryable and prevent an answer with silently missing
recollections. Partially prepared message vectors survive for the retry.

Run `node scripts/remove-chat-memory-associations.mjs CLARA_DIR` to preview the
one-time obsolete-header cleanup, then add `--apply`. It preserves message-body
bytes and all other metadata, timestamps and IDs, without creating backups.

Shared device settings apply across foreground chats and private thinking. They use `memoryContext.enabled`, `.user.limit`, `.user.minScore`,
`.assistant.limit`, `.assistant.minScore`, and `.timeoutMs`. Legacy top-level
`limit`, `minScore`, and `maxChars` remain readable for older clients but do not
control contextual recall; absent role settings use the new defaults.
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

## Temporary work and provenance

Scratchpads are persistent working notes and drafts, distinct from saved memories. Keep externally sourced
facts distinguishable from user facts and model inference through metadata and
source references. Phone records retain explicit untrusted provenance; metadata
is evidence, not permission to perform a device action.

Changing a semantic-memory embedding model or dimensions is an index/data
operation. Conversation recall does not require embeddings. Back up authoritative
Markdown memory records and private conversation files according to [storage](storage.md);
the memory engine's `.memory/` indexes and vectors are rebuildable. PostgreSQL is
not the selected Markdown backend's source of memory records.

## Inline memory recording

Use the [remember shortcode](shortcodes.md#remember-while-responding) for routine
new memories. Its default form keeps the saved passage in the visible reply;
`hidden="true"` hides it. Clara supplies only the body. IDs, timestamps,
invocation identity and assistant source references are runtime-owned. Sources
are supporting context, not original user testimony. Saving does not require
another model call, a title or categories. The existing memory tools remain
available for search, reads, corrections and deletion.

Write small, compact memories, each containing one idea. Each memory should make
sense if you read it two years later with no surrounding conversation. If you’re
remembering several things, save them as separate memories.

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

## Manage memories on a phone

**Memory → Browse** shows full memory texts in a single column, newest created
first. Editing does not change their order. Paging appears above and below the
list. Tap a memory to open its editor; on a phone it fills the screen. The memory text is
first. Optional titles, labels, metadata and original accounts expand separately.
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
