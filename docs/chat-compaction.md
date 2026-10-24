# Compact conversation context

Clara keeps a configurable number of recent transcript messages in their existing
full visible wording and recent attachments (ten messages by default). Earlier messages
use shortened text when a prepared compact view is available. Historical reasoning is removed and ordinary tool payloads become concise runtime
observations throughout history, including the recent window. A completed call and
its result share one outcome marker with stable saved-result references. This does
not wait for the subconscious model.
The full Markdown conversation remains authoritative: the chat display, edits,
search, exports, synchronization, and archive tools still use the original.
Compaction never rewrites the transcript. Automatic recollections are separate
model-context entries reconstructed from `meta.related_memories` references after
compact-view selection. They are never included in the subconscious model's message input or the
message source hash. A compacted message can retain its complete associated
memories; rolling-window eviction removes the message and its recollections together.

The web chat always renders the original transcript. Only the context inspector
shows the model's compact view. If the model echoes a leading compact/source
header into a reply, the output guard removes that runtime prefix before streaming
or saving the reply; quoted examples and later discussion stay literal. Raw model
tokens remain available in diagnostic activity.

## Reading compact messages as Clara

A separate `message_source` observation records `compacted: true` for a derived view, along with the original `session_id` and `message_id`. It is not part of the speaker's words.

Runtime observations retain call IDs, action names, known outcomes and useful saved-result IDs. Redundant reasoning notices are omitted. Hidden inline action expressions remain escaped JSON data; visible action bodies appear once as assistant text. A call record alone does not establish success. Pending or unknown accepted actions must be inspected rather than repeated. Attachment observations retain filenames and asset IDs.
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

Core prepares finalized messages in the background, one at a time, and waits
while foreground agent work is active. Opening a chat in the web UI or finalizing a new user or assistant message
queues only that conversation. Its missing or stale summaries are prepared from
newest to oldest, reusing valid summaries. Reopening a chat reuses prepared records
and does not duplicate work. Renaming, reacting to, or deleting a conversation,
ordinary history reads, and history polling do not activate backfilling. The web
UI explicitly posts to `/api/sessions/[id]/compaction` when an unlocked chat opens;
opening it never waits for compaction or generates a reply. There is no archive-wide
scan at startup or on a timer. Reasoning and tool payloads are removed
deterministically before inference. Separate text spans between structural
observations are compressed independently so the model cannot move activity observations
or collapse the order of an exchange.

Each visible text span is sent once to the selected subconscious model, with the saved prompt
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
succeeds, while completed historical reasoning and tool payloads already use
deterministic observations. Recent attachments keep their existing representation. Chat inference never waits for compaction.

The existing token budget still applies. If even the compact history cannot
fit, oldest optional entries leave context while the complete archive remains
retrievable. Only live tool exchanges within the current run retain their working payloads
and paired native protocol. Once stored as completed history, their payloads
become retrieval markers on the next run. Tool definitions remain available for
new calls; these are separate from historical tool activity.

## Storage and lifecycle

Private derived JSON records live in
`~/.clara/users/<user-id>/chats/.compact/<session-id>/<message-id>.json`.
Each holds ordered text/marker segments, source-content hash, version, model/prompt
fingerprint, methods, preparation timestamp, and optional retry time. Writes are atomic. The source
hash excludes reactions and other metadata that do not change context content.

Edits invalidate derived records; source deletions remove them. Publication
rechecks the current source after inference, so late results cannot resurrect
deleted messages or replace newer edits. Corrupt records fall back to full visible
wording with historical payload markers. After restart, a conversation resumes backfilling when it opens in the web UI or another message
is sent there. Existing valid summaries remain available across restarts. Editing
an inactive conversation or its files does not queue it; its changed messages retain full visible wording with
historical payload markers until opening it or sending a message activates preparation.

## Settings and model connection

Open **Settings → Compaction** and save:

- **Recent messages to keep uncompacted**: defaults to ten. Zero permits prepared
  summaries for every finalized message. Historical tool and reasoning payloads
  use markers at every window size. This changes context selection immediately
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
another message is sent there. Results produced during a model/prompt change are discarded. Old
pipeline records are also invalidated by a version bump.

The subconscious model uses `SUBCONCIOUS_BASE_URL` (falling back to the configured LLM base URL), with
`SUBCONCIOUS_API_KEY` or the configured API key. Model discovery uses the same connection's
router `/api/models` and `/api/aliases` endpoints. No local Python worker or
separate compression model is needed. Compaction requests disable thinking and
use temperature zero and a 256-token output limit, matching qualification.

Shutdown cancels queued/in-flight compaction. Each background message has a
two-minute inference deadline before falling back and retrying.
`CLARA_CHAT_COMPACTION=off` disables background compaction and compact context
selection without removing originals or derived files. Saving compaction settings
does not override this operational switch.

## Verification

Normal tests use isolated files and model doubles. Explicit real-model
qualification uses only synthetic messages:

```sh
CLARA_COMPACTION_LIVE=1 \
SUBCONCIOUS_BASE_URL=http://127.0.0.1:8080/v1 \
npx vitest run src/lib/server/chat/compaction.live.test.ts
```

Inspect `/tmp/clara-compaction-qualification.json` for short, technical,
negation, uncertainty, correction, warmth, and tool-heavy examples. Acceptance
gates and a small sample do not establish universal semantic fidelity.

## Inspect the model context

Use **Inspect Clara’s context** in the chat header. The inspector has two clearly
labelled views:

- **Last sent request** shows the complete latest Clara-to-model API request,
  captured immediately before the provider call after context selection,
  normalization, runtime injections and retry instructions. It includes the SOUL,
  shortcode instructions, presence, memory, messages in order, tool exchanges,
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

Only the latest submitted request per chat is saved, privately and atomically,
in `chats/.context/<session-id>.json`. There is no historical capture for requests
sent before this feature was installed. Edits or deletions of finalized messages
invalidate the saved snapshot; deleting the chat removes it. New messages do not
rewrite that historical request until the next model call. The Markdown archive
remains unchanged. Normal profile ownership and private-chat locking apply to
both views; snapshots contain sensitive context and should be backed up privately.

## Existing archives and cache migration

Canonical Markdown chats already hold structured tool/action parts and metadata; no blanket rewrite of participant speech is needed. Version 4 compact records use escaped JSON observations instead of bracketed markers. Reads of valid version 3 records reuse their text summaries and reconstruct only structural observations from the hash-matched canonical source. Stale, malformed or incompatible records fall back to the source, never guessed text.

To migrate existing prepared caches explicitly, preview with:

```sh
node --experimental-transform-types scripts/migrate-runtime-context.mjs ~/.clara
```

Wait for all Clara runs/jobs to finish, stop Core, then apply with an unused backup directory outside `~/.clara`:

```sh
node --experimental-transform-types scripts/migrate-runtime-context.mjs ~/.clara --apply ~/clara-context-backup-TIMESTAMP
```

The script backs up every affected source chat and old cache with SHA-256 manifest entries before writing. It checks source/cache bytes before each atomic update, verifies saved records, preserves all text summaries and chat bytes, and is idempotent. It does not alter SOUL, presence entries, memories, receipts or jobs. Restart Core after completion. The read-time compatibility path also supports archives restored from older backups.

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
