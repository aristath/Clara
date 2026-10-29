# Conversations

Go implementation of Clara's existing Markdown conversation storage and lexical
search. The format, numeric message IDs, revisions, search ranking and limits,
and synchronous application interfaces are retained from the TypeScript engine.

Each conversation still has one authoritative Markdown file. Notes, queue
receipts, reading state, compacted views, action records and recovery information
remain inside it. Active, archived and worker locations are unchanged. The
existing profile-wide `.message-sequence` remains the message ID allocator.
The package adds no persistent indexes, companion files, databases or migration
format. Atomic publication uses temporary files that are removed after writing.

The package owns the Markdown codec, action encoding, document access and
publication, archive placement, revisions, message ID allocation and lexical search. Raw-file paging and literal archive searches also use the package, with their
existing character offsets and byte budgets.

Existing TypeScript callers retain their runtime
caches, API record projection, streaming state and application lifecycle hooks: scheduling, execution,
compaction inference, memory recall, access checks and UI delivery.

Build with `npm run conversations:build`; check with
`npm run conversations:check`. The `.bin/conversations` executable accepts
newline-delimited JSON requests on stdin and returns one JSON reply per line.
The TypeScript bridge keeps one Go child alive. A supervised I/O worker preserves
the existing synchronous mutation ordering and reports worker failures to blocked
callers. Small document edits cross the pipe as changes against the observed
snapshot; the Go writer still checks revisions and publishes the complete file.
Canonical parser changes are reflected in the existing in-memory caches. Transport uses pipes
and memory; it does not create transport files or a network service.

`testdata/predecessor.json` contains synthetic examples captured from the original
TypeScript implementation before replacement. Tests compare serialized Markdown,
decoded values, validation errors, selected-message recovery, action summaries,
Unicode behavior and lexical search. The original application integration tests
exercise streaming, edits, archive/restore, privacy, queued input, accepted work,
action outcomes, compaction and recovery through the Go implementation.
