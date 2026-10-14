# Markdown conversation storage

Core stores complete conversations and their metadata in Markdown files. Model
context uses a bounded recent window; older entries remain in the archive and
can be retrieved directly. Legacy SQLite sources are retained for safekeeping.

## Transcript format

Each user's conversations live in `~/.clara/users/<user-id>/chats/<conversation-id>.md`.
The filename is the stable conversation ID, including internal worker and autonomy
conversation IDs. Archived and private conversations use the same format.

JSON front matter between `---` lines holds the title, title source, creation and
update timestamps, agent, archive timestamp, and conversation metadata. Existing
privacy password verifiers and goal metadata retain their values; passwords are
never written to the file.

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
stale live file after interruption. This avoids rewriting a 41.7 MB existing
autonomy archive for every streamed chunk. Scoped tools must consult the parent
conversation's privacy metadata when accessing live output.

A small in-memory hot cache uses inode, size, modification and change timestamps
to detect file changes; it is never a persistent index or an alternative source of
history. Rolling-window selection counts each complete exchange once and checks
the final request again with the existing safety estimator.

## Runtime integration

All chat operations use the file store: messages and streaming persistence,
privacy, titles, reactions, queue receipts, goals, voice selection, worker and
autonomy conversations, background delivery, search, memory review and client sync.
The old SQL chat readers and compaction engine are removed.

Model requests use a token-bounded recent window with response headroom.
Older entries leave the request, not the file. Reasoning is excluded from automatic
replay. Complete tool exchanges remain paired. Automatic/manual summarization and
context snapshot maintenance are removed; bounded file tools allow direct history
retrieval within the owning user's chats directory and respect private-chat locks.

The migration must open every user's legacy database read-only, include public,
archived, private and internal chats, preserve metadata/message IDs/receipts and
reactions, and compare source records against parsed destination files. It must be
restartable without overwriting a conversation modified after migration. Existing
SQLite records remain intact for safekeeping. Production migration follows the
deployed cutover, with chat writes quiesced for that boundary.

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

Revert retains the selected message and removes only the messages after it.
Edit and resend replaces the selected message and the messages after it.
The replacement response returns canonical messages and reactions, so clients
apply the committed change and leave editing without requiring a second read.
Web history actions stay disabled until the write completes; rejected writes
leave the editor and history intact. Resends use the ordinary retryable outbox.

An edit invalidates the old pending sends and goal continuation. The transcript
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
