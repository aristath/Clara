# Markdown conversation storage

Core stores complete conversations and their metadata in Markdown files. Model
context keeps ten recent messages in full and uses a separate
[compact view](chat-compaction.md) for older prepared messages, within the model's
token budget. Original entries remain in the archive and can be retrieved
directly. Legacy SQLite sources are retained for safekeeping.

## Reading or editing the archive as Clara

Use `search_previous_chats` and `read_chat_messages` for ordinary conversational
recall; they return visible discussion and usable source references. Use the
following file tools when you specifically need the literal Markdown archive,
including its stored reasoning/tool entries. These tools are scoped to the
current user's chats and remain subject to their normal permissions.

- `chat_list_files({})` returns file paths, titles, archived status and locked
  status as JSON text. Locked titles are masked. Use a returned relative path
  such as `conversation-id.md` for the other file tools.
- `chat_search_files({"query":"exact phrase","limit":20})` finds case-insensitive
  literal substrings. Optional `path` restricts the search to one file; `limit`
  is 1–50, default 20. Its JSON-text matches include `path`, Unicode-character
  `offset`, and an excerpt. This is literal archive search, not semantic search
  or the visible-message projection. It has no pagination offset; narrow the
  query or file when the result reaches its limit.
- `chat_read_file({"path":"conversation-id.md","offset":0,"max_chars":4000})`
  reads a page. `max_chars` defaults to 16000 and accepts 1–16000, also subject
  to the current byte budget. Follow `data.nextOffset` until null. The result's
  `data.sha256` hashes the complete file, not just that page. If the hash changes
  between pages, reread before preparing an edit.
- `chat_write_file` replaces an existing inactive conversation file. Send
  `path`, complete valid Markdown `content`, and `expected_sha256` from the read.
  It rejects a changed hash, a running conversation, live output files, changed
  conversation identity, or message IDs used by another conversation. It is not
  a create-conversation endpoint and has no append flag.

The only permitted paths are a top-level chat `.md` file or its `.live/<id>.md`
output, inside the owning user's chats directory; locks are checked through the
parent conversation for both. A live file can be read but not written. Do not
replace an archive from an excerpt or partial page, or use generic `write_file`
to bypass the conversation checks. For a user's ordinary correction or
edit-and-resend action, use the [chat UI and API behavior](chat.md#correcting-claras-responses)
rather than reconstructing a transcript by hand.

## Transcript format

Each user's conversations live in `~/.clara/users/<user-id>/chats/<conversation-id>.md`.
The filename is the stable conversation ID, including internal worker and autonomy
conversation IDs. Archived and private conversations use the same format.

JSON front matter between `---` lines holds the title, title source, creation and
update timestamps, agent, archive timestamp, and conversation metadata. Existing
privacy password verifiers retain their values; passwords are
never written to the file. `meta.related_memories` records per-message automatic
recall associations, keyed by message ID. Entries hold source hashes, lookup state,
collection scope and memory IDs/scores, never copied memory bodies. These references
are materialized beside the triggering message only in model context. They stay
outside conversation text and per-message compaction. See [memory](memory.md#automatic-recall-and-chat-search).

Entries use `=== CHAT DIVIDER:` headers with a speaker, UTC ISO timestamp, entry
type and stable ID. An entry ID is `<message-id>.<part-index>.<segment-index>`;
tool entries also identify their call ID and tool name. Compact JSON in the header
preserves message state, request receipts, reactions and multipart grouping without
encoding the conversation body. Existing numeric message IDs remain unchanged
during migration so clients and saved references keep their identities.

Text is readable Markdown. Reasoning inside `<think>` tags is stored in separate
`REASONING` entries and reconstructs exactly, including unfinished streaming
reasoning. Tool calls, responses, attachments and external-context parts retain
their structured JSON; binary media remains in the existing asset store. Empty
streaming messages have an `EMPTY` entry. Migrated legacy summaries have
`CONTEXT-SUMMARY` entries; they remain in the archive and are excluded from rolling
context. File order is authoritative.

A content line matching zero or more backslashes followed by
`=== CHAT DIVIDER: ` receives one additional leading backslash. Parsing removes
exactly that added backslash. One writer-added newline ends each entry; all body
newlines, including trailing newlines, remain content. This makes divider quoting
and body boundaries reversible.

Malformed files are errors, never missing conversations. Writes validate the
transcript and atomically replace a private-permission file. Files and the chats
directory cannot be symlinks. No database or persistent search index is used by
the file store.

Numeric message allocation uses a small `.message-sequence` file. Migration seeds
it from SQLite's allocation watermark, including previously deleted message IDs,
so restored clients cannot miss new messages behind an older sync cursor.

Active assistant output is persisted as a small Markdown file under
`chats/.live/<conversation-id>.md`. The archive contains its streaming placeholder;
chat readers combine it with the live output. Completion commits that output into
the main archive once and removes the live file. A finalized archive wins over a
stale live file after interruption. This avoids rewriting a large
autonomy archive for every streamed chunk. Scoped tools must consult the parent
conversation's privacy metadata when accessing live output.

A small in-memory hot cache uses inode, size, modification and change timestamps
to detect file changes; it is never a persistent index or an alternative source of
history. Rolling-window selection counts each complete exchange once and checks
the final request again with the existing safety estimator.

## Runtime integration

All chat operations use the file store: messages and streaming persistence,
privacy, titles, reactions, queue receipts, voice selection, worker and
autonomy conversations, background delivery, search, memory review and client sync.
The old SQL chat readers and compaction engine are removed.

Model requests select the derived per-message compact view before applying the
token budget and response headroom. The latest ten transcript messages retain
their full context representation. Reasoning is excluded from automatic replay;
older compact entries replace tool payloads with activity markers. Current native
tool exchanges remain paired. The separate compact records never change this
archive. Bounded file tools allow direct history retrieval within the owning
user's chats directory and respect private-chat locks.

## Operator migration

These are one-time conversion instructions, not part of normal chat or model
recall. The migration opens every user's legacy database read-only, includes
public, archived, private and internal chats, preserves metadata/message IDs/receipts
and reactions, and compares source records against parsed destination files. It is
restartable without overwriting a conversation modified after migration. Existing
SQLite records remain intact for safekeeping. Production migration requires chat writes to be quiesced for that boundary.

The migration script is [scripts/migrate-chats.mjs](../scripts/migrate-chats.mjs).
The migration script is qualified with Node 22.23 and Node 24.19. All user directories are included by default; `--user ID`
restricts an inspection to one owner. `--root PATH` selects an alternate Clara data
root for rehearsal. `--dry-run` validates conversion without writing chat files;
`--verify` requires every destination file to exist and match the source.

```sh
node scripts/migrate-chats.mjs --dry-run
node scripts/migrate-chats.mjs
node scripts/migrate-chats.mjs --verify
```

## Runtime records and the archived database

The complete transcript and per-conversation metadata are authoritative Markdown.
Small runtime files under `.queue/` and `.runs/` hold send receipts and run lifecycle
records. `.sync/` holds hashes and revision/delete cursors required by the existing
phone protocol; it contains no duplicate message bodies and is not used for recall.
Direct file edits are reconciled by sync. Restart recovery retains nonempty partial
assistant output, removes empty placeholders and marks unfinished runs interrupted.

Migration copies unrelated per-user state into `.state.sqlite`, removes the chat
schema from that copy, and leaves `.sessions.sqlite` untouched. Assets, phone
commands and generic tool jobs continue to use their existing independent stores.
Core refuses to start against an unmigrated legacy user database. Install the code,
quiesce Core, run migration and exact verification, then start the new runtime.
Migration includes private, archived and internal transcripts, reactions and review
cursors, queues, run records, historical run events and existing phone cursors.

## Removing remaining database chat records

Tool-result overflow is stored in private `chats/.results/<id>.json` files.
Recovery manifests and consumed job-result versions are in `chats/.recovery/`.
The generic execution ledger continues to own jobs and their full outputs.
Core reads no chat-specific tool-result or checkpoint tables.

For an install already migrated to Markdown, stop Core and run
`node scripts/migrate-chat-records.mjs`, followed by the same command with
`--verify`, before starting the new build. This exports all users' remaining
result and checkpoint records from `.state.sqlite` read-only, preserving IDs,
exact output, manifests and acknowledgement state. Existing files must match;
nothing is overwritten. The export leaves `.state.sqlite` unchanged and never opens the archived
`.sessions.sqlite`. A fresh full
chat migration exports these records and omits their tables from the state copy.

Chat recovery runs when the file store first opens, independently of SQLite.
Compaction and embedding-index endpoints return HTTP 410 for older clients;
current web and Android clients offer neither operation nor compaction settings.

History edits retain unchanged message IDs, timestamps, reactions, request receipts,
attachments, and background-job ownership. Web and Android clients send retained
message IDs and the last message ID they saw. Core returns HTTP 409 if a reply is
running or that history has changed; it does not overwrite a newer conversation.
IDs in a replacement identify retained canonical rows, including any background
results delivered since the client read them. Older clients without IDs retain an
exact matching prefix. New or changed rows receive new IDs.

Revert deletes the selected message and every message after it, retaining only
the earlier history. Reverting the first message leaves an empty conversation.
Recollections and derived context belonging to deleted messages are removed too.
Edit and resend replaces the selected message and the messages after it.
The replacement response returns canonical messages and reactions, so clients
apply the committed change and leave editing without requiring a second read.
Web history actions stay disabled until the write completes; rejected writes
leave the editor and history intact. Resends use the ordinary retryable outbox.

An edit invalidates the old pending sends. The transcript
stores the queue cutoff with the edit, so restart recovery cannot dispatch the old
branch if the process stopped before receipt cleanup. Receipts remain available
for duplicate request detection. Background results for retained messages still
land in their original rows.

An unreadable transcript is shown as needing repair and returns HTTP 422 when
opened. Healthy conversations continue to work. Phone sync preserves existing
messages while a file is unreadable and notices repairs through file fingerprints.
Metadata polling and sync cache unchanged file projections; they do not reparse
every transcript on each poll. Full transcript parsing remains on demand.

When older entries leave model context, Clara receives an explicit archive-retrieval
instruction. A regression exercises the actual search/read tool loop against old
comic decisions absent from the initial model request. This verifies the retrieval
path with a controlled model, rather than asserting that every model will always
choose to retrieve history.
