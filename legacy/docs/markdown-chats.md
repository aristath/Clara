# Markdown conversation storage

The Markdown codec, file operations and lexical conversation search run in the
independent Go package [`packages/conversations`](../packages/conversations/README.md).
Go Core composes that package with native chat admission, live streams and
lifecycle. The retained Go executor owns physical handles and accepted results
until canonical publication. The browser renders these contracts without another
conversation writer.

Each conversation has one authoritative file:
`~/.clara/users/<user-id>/chats/<conversation-id>.md` for active chats, or
`~/.clara/users/<user-id>/chats/archived/<conversation-id>.md` for archived chats.
Delegated worker conversations live in `chats/workers/<conversation-id>.md`,
including archived workers. Worker metadata determines placement, not the filename.
Archiving and restoring move the same file; IDs, messages and references stay
stable. Readers, search, action recovery and media references find all three locations.
The archive folder stays inside the same profile and retains its access controls.
Normal, archived, private, autonomy and subconscious conversations use the same
format and retain their account boundaries. Actual media and saved memories have
their own owners; the chat references them.

The file contains the conversation, its settings overrides, note, reading state,
accepted input, follow-ups, action records and per-message compaction. Runtime
indexes are rebuildable in-memory data. Model-request
snapshots and detailed activity are transient inspection data.

## Reading and editing as Clara

For ordinary conversational recall, use `search_previous_chats` and
`read_chat_messages`. They return discussion and source references without storage
metadata. Read this document when you need to inspect or edit the archive itself.

- `chat_list_files({})` returns paths, titles, archive status and lock status.
  Locked titles are masked. Use the returned relative path, such as `CHAT_ID.md`
  or `archived/CHAT_ID.md` or `workers/WORKER_ID.md`.
- `chat_search_files({"query":"exact phrase","limit":20})` searches literal
  archive text, including reasoning and action records. Optional `path` restricts
  the search. Matches include Unicode-character offsets. Narrow the query if the
  result limit is reached.
- `chat_read_file({"path":"CHAT_ID.md","offset":0,"max_chars":4000})` reads a
  page. Follow `data.nextOffset` until null. The default/maximum page is 16000
  characters, also subject to the tool-result byte budget.
- To read one complete message without the rest of the conversation, add
  `"message_id":42`. The selected document contains the chat header and that
  message block. Long selected messages are paged using the same offsets.
- Every read returns `data.sha256` for the **whole current file**, including when
  reading a selected message or page. If that hash changes between pages, reread
  before editing.
- `chat_write_file({"path":"CHAT_ID.md","content":"COMPLETE_DOCUMENT",
"expected_sha256":"HASH"})` replaces an existing inactive chat.
- To replace only a selected message, pass the same `message_id` used when reading
  it, its complete selected document as `content`, and the whole-file hash.
  Other messages and chat-level state are retained.
- `conversation_memory_read` and `conversation_memory_write` read/replace the
  conversation note directly. Replacing the note does not require reproducing the
  archive.

Only chat Markdown files at the top level or inside `archived/` or `workers/` in your account
are accessible. Locks and tool
permissions apply. Finish or stop an active turn before editing its file. Writes
reject stale revisions, malformed documents, changed conversation identity and
message IDs owned by another conversation. File tools do not create chats.
If a later message has damaged metadata, raw pages and other complete messages
remain readable while the identity/privacy header is valid. Reads include
`history_error`. A repaired whole document must pass validation and use the current
whole-file hash; stale snapshots cannot repair or restore a file implicitly.
Never replace a file from a partial page. Do not use generic filesystem tools to
bypass the conversation checks.

For ordinary corrections, edit-and-resend and revert, use the chat UI/API.
Revert removes the selected message and everything after it. Unchanged retained
messages keep their IDs, provenance, reactions, attachments and action ownership.
Accepted requests are identified durably so a lost acknowledgment cannot bring a
discarded branch back.

## Format 2

The first block is `<!-- clara:chat -->`, followed immediately by one compact JSON
metadata line and its body-ending newline. Chat metadata contains `format:2`,
`id`, title (`name`), title source, creation/update timestamps, agent, archive
state, `meta` and a storage revision. Creation/update/archive timestamps are ISO
UTC strings with whole-second precision on disk. The application API uses epoch
milliseconds as its unit, with whole-second values.
`meta` holds privacy controls and explicit conversation overrides. Global settings
remain global. Password verifiers are preserved; plaintext passwords are not
stored.

A simple message looks like this:

```text
<!-- clara:message -->
{"id":42,"role":"user","created_at":"2026-10-26T14:00:00Z"}
An ordinary Markdown message.

<!-- clara:end-message -->
```

The message header has stable numeric `id`, `role` (`user` or `assistant`) and an
ISO UTC `created_at` at whole-second precision. `state` defaults to `final`; `streaming` identifies an
unfinished placeholder. `version` is the internal content version and defaults to `1`.
A simple plain-text body is the default. Request receipts, finalization time,
reactions and archival summary classification are optional metadata. Authorship
and provenance are preserved independently of storage sections.

For multipart content, the message header sets `simple:false`. Each ordered
`<!-- clara:part -->` block has one compact JSON descriptor followed by prose:

```text
<!-- clara:part -->
{"type":"text","source":"speech"}
The transcribed words.

<!-- clara:part -->
{"type":"image","assetId":"ASSET_ID","filename":"photo.png","mimeType":"image/png"}
```

Text and external-context parts store their `text` as Markdown. Tool-result parts
store `result` as Markdown. Other structured properties, including tool-call
arguments and attachment references, stay in JSON descriptors. Existing saved
reasoning stays in the original text with its exact delimiters and whitespace;
it is not silently rewritten or newly inserted into model context. File order
and part order are authoritative. A message has exactly one header and one end
boundary; its metadata is not repeated for each part.

Optional blocks within a message:

- `compacted`: source hash, model/prompt fingerprint, format version, preparation
  time and methods. Subsequent `segment` blocks contain `type:text` or
  `type:marker` metadata and their Markdown text. The original message remains.
- `action`: stable action identity, inputs, status, any necessary execution and
  delivery information, and an understandable outcome. Completed records can reference their original call/result parts instead of duplicating inputs and outputs; source hashes detect later edits. Temporary workflow
  checkpoints exist only while needed. Outcomes are prose, not JSON-escaped text.

Chat-level blocks precede messages:

- `state`: the current follow-up and other small fixed state when present.
- `read` and `read-pending`: the read position and independently readable receipts.
- `reader` and `reader-source`: bookmark controls and its source-message references.
- `run`: one concise run lifecycle/outcome record.
- `checkpoint`: references to accepted work and consumed result versions.
- `queued`: one accepted request's receipt/options/status; `queued-part` blocks
  hold its content as prose until linked to the original message. Completed
  receipts keep a content fingerprint rather than another copy of the message.
- `result`: exact overflow text, with its owner and retrieval metadata, when no
  canonical action result already owns that output.
- `note`: Clara's deliberately retained conversation note as ordinary Markdown.
- `action`: accepted work that has no originating message yet, or temporary
  cancellation state after its source was removed.

Unknown sections, duplicate IDs, missing boundaries, invalid parts and malformed
JSON are errors. The error identifies the block and physical line; subsequent
boundaries remain independently locatable for repair. Unreadable chats stay
visible as needing repair and are never treated as empty. Healthy conversations
continue to work.

### Exact body preservation

Every body line beginning with zero or more backslashes followed by
`<!-- clara:` gains one leading backslash when saved. Reading removes precisely
that added escape. This applies inside code fences too, so literal boundary
examples never become structure. One writer-added newline ends each body; any
original trailing newlines remain content. Do not manually remove these escapes
from a stored body. Tool reads return archive syntax; ordinary message reads
return the decoded original text.

## Writes, streaming and recovery

Core publishes validated private files atomically. Temporary write files are
removed; there are no retained backup copies or redo journals. Revision and file
fingerprint checks reject stale snapshots, including direct edits made without
changing the stored revision. Symlink files/directories are rejected. Duplicate IDs in both locations are an
error, never an invitation to overwrite one copy. The archive timestamp is
committed before the file moves; startup finishes a move interrupted between
those two steps without changing message content.

User input is durable when accepted. Go publishes bounded batches of assistant
text and tool/media parts to the canonical conversation before Core broadcasts
them. A failed publication retains its pending batch for recovery. Run creation,
assistant-row splitting, and completion each combine their related durable
changes in one publication. Lost replies reconcile the existing run and message
identities without appending output twice.

Startup reconciles saved partial output and run records with retained execution.
A Core replacement reattaches to accepted physical work rather than starting it
again. Interrupted work without a surviving execution owner is reconciled through
its canonical run/action state; action-bearing placeholders retain recovery
information. Ephemeral runs keep their content and replay state in memory.
See [live runs](go-live-runs-handoff.md) and [result recovery](go-result-recovery-handoff.md).

Accepted actions are committed before execution and outcomes are committed after
completion. Pending external operations retain their handles. Interrupted actions
with uncertain external effects become `unknown`; they are inspected rather than
resubmitted. The scheduler indexes these records in memory and excludes archived
outcomes from active polling. Action identity remains available for recovery and
repeat-request detection.

History truncation invalidates affected follow-ups, compaction, reading state and
future conversation notes. Unfinished actions from removed messages retain only
the cancellation state needed to stop/observe their work. Deleting a chat first
cancels or settles its accepted work, then physically removes its canonical file.
Late callbacks are rejected by the existing owner guards; there is no persisted
deleted-chat file or separate deletion ledger. See [chat queue](chat-queue.md).

A profile-level `.message-sequence` is the shared numeric ID allocator. It is not
a per-chat companion file; its high-water mark prevents deleted IDs being reused.

## Migration

The one-time conversion is an external maintenance operation performed while Core
is stopped after its work becomes idle. It verifies original content, folds
necessary companion state into each chat, and removes superseded files after
successful validation. It creates no additional backups. Migration scripts and
legacy parsers are not shipped with the runtime; Core reads format 2 exclusively.
