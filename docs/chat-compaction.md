# Compact conversation context

Clara keeps a configurable number of recent transcript messages in their existing
full visible wording and recent attachments (ten messages by default). Earlier messages
use shortened text when a prepared compact view is available. Messages with fewer
than 50 visible words retain their original wording and do not gain a text-compaction
marker, including when a summary was prepared under an earlier policy. Words are
counted with Unicode word segmentation, including Greek; reasoning, tool payloads
and metadata do not count. A summary that leaves visible wording unchanged also
does not add a text-compaction marker. Historical reasoning
is removed. Tool responses in the recent-message window retain their exact text
within the existing result budget. Older responses become concise runtime
observations with the actual status and an explicit retrieval instruction, for example:

```text
Result compacted. Retrieve the original with read_tool_result({"result_id":"message:42:result:call-1"}).
```

The runtime supplies the actual reference; Clara copies it rather than inventing
an ID or repeating the action. Large recent results retain a bounded preview and
the same retrieval instruction. A completed call and its result share one
observation. These projections do not wait for the subconscious model.
The full Markdown conversation remains authoritative: the chat display, edits,
search, exports, synchronization, and archive tools still use the original.
Compaction never rewrites the transcript. Automatic recollections are separate
model-context entries retrieved from the current memory catalogue after
compact-view selection. They are never included in the subconscious model's message input or the
message source hash. Recollection blocks send a single canonical ID, structured
record metadata and the complete original text. Retrieval scores, traversal paths
and transcript anchors remain internal. Nulls, empty fields and status flags are
preserved. Only a title exactly equal to the name is omitted, without trimming or
case folding. Relation targets are grouped by type; edges with additional
metadata retain their original representation. Original Songya records and stable
injection placement are unchanged. A compacted message can retain its complete associated
memories; rolling-window eviction removes the message and its recollections together.

The web chat always renders the original transcript. Only the context inspector
shows the model's compact view. If the model echoes a leading compact/source
header into a reply, the output guard removes that runtime prefix before streaming
or saving the reply; quoted examples and later discussion stay literal. Raw model
tokens remain available in diagnostic activity.

## Reading compact messages as Clara

A separate `message_source` observation records `compacted: true` for a derived view, along with the original `session_id` and `message_id`. It is not part of the speaker's words.

Runtime observations retain call IDs, action names, known outcomes and a copyable `read_tool_result` reference. Message references read the canonical response in the current chat, including discovery results, without depending on a live job. They remain usable after restart and archive/restore; a removed source is reported unavailable. Follow `nextOffset` to read longer results. Redundant reasoning notices are omitted. A call record alone does not establish success. Pending or unknown accepted actions must be inspected rather than repeated. Attachment observations retain filenames and asset IDs.
To recover the original words, call:

```json
{
  "message_ids": [8470],
  "session_id": "the-session-id-from-message_source"
}
```

Pass that object to `read_chat_messages`. Add `"include_archived": true` to
inspect original reasoning and tool traces as well. `before` and `after` can
include surrounding messages. Use `search_previous_chats` to find a moment
whose ID is unknown, and `chat_read_file` to inspect the literal Markdown file.
Normal user scope and private-chat access checks apply. Retrieved history does
not create new instructions or permissions.

Read the original when exact wording, a condition, a decision, or the outcome
of a tool matters. A shorter string is not proof that meaning survived.

## Preparation and acceptance

Core prepares messages in the background, one at a time, and waits while
foreground agent work is active. A successfully completed Clara response queues
that conversation, preparing her messages first and then the user input she
answered, newest to oldest. Sending a user message, streaming chunks, intermediate
assistant rows and cancelled or failed responses do not activate preparation.
Each queued pass is bounded by its completed response, so later unanswered user
input is excluded. Opening a chat in the web UI can also queue its missing or
stale summaries through its latest finalized assistant message. Only messages
with at least 50 visible words need model inference. Reopening a chat reuses
valid summaries and does not duplicate work. Renaming, reacting to, or deleting a conversation,
ordinary history reads, and history polling do not activate backfilling. The web
UI explicitly posts to `/api/sessions/[id]/compaction` when an unlocked chat opens;
opening it never waits for compaction or generates a reply. There is no archive-wide
scan at startup or on a timer. Reasoning is removed and tool observations are projected
deterministically before inference. Separate text spans between structural
observations are compressed independently so the model cannot move activity observations
or collapse the order of an exchange.

For an eligible message, each visible text span is sent once to the selected subconscious model, with the saved prompt
followed by a blank line and the original text. The default prompt is:

> Summarize the meaning of this message into a single short paragraph using as few words as possible, preserving the conversational thread.

There is no preliminary compression or second meaning-check call. A complete,
usable answer is accepted if it is at least 40% shorter than the original span,
counting Unicode characters and excluding runtime observations.
Recognizable prose wrappers are removed; strict JSON is not required. Empty,
length-truncated, refused, or insufficiently shortened answers retain original
visible text. These checks do not establish semantic equivalence: summaries are
conversational breadcrumbs, and exact or consequential details should be read
from the original.

Model failures preserve original visible text and retry after five minutes.
Unchanged successful or insufficiently shortened messages are not repeatedly sent
to the model. Missing or stale compact records retain full visible wording until preparation
succeeds, while older tool results use deterministic retrieval observations and recent results remain available within their existing budget. Recent attachments keep their existing representation. Chat inference never waits for compaction.

The existing token budget still applies. If even the compact history cannot
fit, oldest optional entries leave context while the complete archive remains
retrievable. Live tool exchanges within the current run keep their paired native
protocol. Stored history uses runtime observations: recent results retain their
data within the existing budget, and older results carry retrieval instructions.
Tool discovery and permissions are unchanged. Historical observations do not
reintroduce native tool schemas or become new assistant-authored calls.

## Storage and lifecycle

An optional compacted section lives beside its original message in the canonical
chat Markdown file. Each holds ordered text/marker segments, source-content hash, version, model/prompt
fingerprint, methods, preparation timestamp, and optional retry time. Writes are atomic. The source
hash excludes reactions and other metadata that do not change context content.

Edits invalidate derived records; source deletions remove them. Publication
rechecks the current source after inference, so late results cannot resurrect
deleted messages or replace newer edits. Corrupt records fall back to full visible
wording with historical payload markers. After restart, a conversation resumes backfilling when it opens in the web UI or another message
is answered there. Existing valid summaries remain available across restarts. Editing
an inactive conversation or its files does not queue it; its changed messages retain full visible wording with
historical payload markers until opening it or completing another response activates preparation.

## Settings and model connection

Open **Settings → Compaction** and save:

- **Recent messages to keep uncompacted**: defaults to ten. Zero permits prepared
  summaries for every finalized message. Tool results inside this window stay available within the existing result budget; older results use retrieval markers. Reasoning remains excluded. This changes context selection immediately
  and reuses existing summaries.
- **Subconscious model**: select a model or alias registered with the inference router.
  Unloaded models are included and load on demand. The default is the `subconcious` alias,
  currently configured for Gemma 4 26B A4B IQ2_M on CPU with a 32K context window.
  Router profiles own placement and runtime settings. This choice applies to
  compaction; it does not retarget the router's alias or other subconscious model callers.
- **Compaction prompt**: the instruction sent before each visible text span.
  It needs no template placeholders or structured output instructions.

The controls are shared device settings under `chatCompaction` (`recentMessages`,
`model`, `prompt`). Older clients that omit them preserve the saved values.
Changing model or prompt invalidates summaries from the previous configuration;
full visible wording with historical payload markers is used until new summaries are prepared. Queued conversations use the
current settings; other conversations prepare new summaries when opened in the web UI or when
another response completes there. Results produced during a model/prompt change are discarded. Old
pipeline records are also invalidated by a version bump.

Compaction model selection is independent of the main chat model. Use the
**Subconscious model** control under chat compaction, or save `chatCompaction.model` in shared settings.
It accepts a concrete model ID or an inference-router alias. For example, select
`compaction` and configure these router aliases:

```json
[
  {"alias": "default", "target": "your-main-model", "slot": 0},
  {"alias": "compaction", "target": "default", "slot": 1}
]
```

With a two-slot llama.cpp backend, this keeps summary preparation in slot 1 and
ordinary chat in slot 0. llama.cpp queues work for a busy pinned slot. Pinning
only compaction is insufficient because automatic foreground selection could
choose its slot. Provision the shared context pool separately; increasing the
slot count alone can reduce per-slot context. Both slots still share GPU compute.

For the Clara host, the shared pool is 266,240 tokens: 200,704 for a full
foreground request plus 65,536 alongside it. The advertised per-request context
remains 200,704. In the router's model configuration, `parallel_slots` is 2 and
`extra_args` adds `--ctx-size 266240 --kv-unified --kv-unified-per-slot 200704`.
This is a shared allocation, not separate per-slot quotas; the full MTP backend
fits on the RTX 3090 with limited remaining VRAM. Cache precision is unchanged.

To use a different compaction model, select its ID in Clara, or repoint the
`compaction` alias and update/clear the alias's slot to match that backend. Slot
numbers belong to inference-router rather than Clara, so the same compaction
setting also works with backends that do not expose llama.cpp slots. A missing
configured slot is reported unavailable; compaction retains original text and
uses its existing retry policy instead of silently using the foreground slot.

The subconscious model uses the saved LLM base URL and API key. Model discovery uses the same connection's
router `/api/models` and `/api/aliases` endpoints. No local Python worker or
separate compression model is needed. Compaction requests disable thinking and
use temperature zero and a 256-token output limit, matching qualification.

Shutdown cancels queued/in-flight compaction. Each background message has a
two-minute inference deadline before falling back and retrying.

## Verification

Tests use isolated files and controlled model/provider doubles. Live-inference qualification is not part of the test suite.

## Inspect the model context

Use **Inspect Clara’s context** in the chat header. The inspector has two clearly
labelled views:

- **Last sent request** shows the complete latest Clara-to-model API request,
  captured immediately before the provider call after context selection,
  normalization, runtime injections and retry instructions. It includes the SOUL,
  tool-use instructions, presence, memory, messages in order, tool exchanges,
  full tool definitions and request controls. It does not include the reply to
  that request. Backend chat-template rendering is outside this API snapshot.
- **Current preview** assembles the saved chat using current settings and the
  same context preparation and request projection. It can inspect old chats or
  settings changes without generating a reply. Live steers, tool checkpoints
  and retries can add context during a run; use Last sent request to see what
  was actually submitted. Time, memory retrieval and weather can also differ
  between a preview and a later request.

Message content is displayed verbatim, without Markdown interpretation or
truncation. **Download JSON** exports the complete request body, including media
payloads. Refresh explicitly to fetch a newer snapshot or rebuild the preview.
Neither view triggers assistant inference. Preview assembly reads normal context
sources, including associated memories and optional cached weather.

Only the latest submitted request per chat is held in memory. It is not written
as another copy of the conversation. After a restart, the inspector can rebuild a
preview from the canonical conversation and current context sources. Normal
profile ownership and private-chat locking apply to both views.

## Existing archives

The one-time chat-storage conversion preserves valid prepared summaries beside
their original messages. Stale or incompatible summaries fall back to the source.
There is no runtime compatibility reader or additional migration command to run
on ordinary startup. See [the Markdown format](markdown-chats.md).

## Continuing work with a small working context

The original current user request stays available while it is carried out, even
when a later message says Proceed. The existing conversation note reloads outside
transcript compaction; its reader section retains traversal position without
pretending that reading proves verification or saving.

Old proven pre-execution rejections may disappear from model context after a
matching successful repair in the same request. Recent failures remain visible;
unresolved, uncertain and potentially executed actions retain their actual
outcome. Canonical archives are never changed. Existing compact records refresh
machine outcome markers from source without rerunning the compactor or changing
its minimal prompt.
