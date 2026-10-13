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
