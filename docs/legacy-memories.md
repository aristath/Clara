# Personal legacy memories

The bundled `capture-legacy-memory` playbook (**Capture legacy memory**) records
one personal memory as one permanent Markdown file. It runs as the requesting
user. An explicit request to record a memory needs no additional confirmation.
The collection is separate from Clara's semantic memory, chats, temporary
artifacts, and source code. Files are authoritative; there is no legacy database.

The opt-in Markdown engine backend wires this same playbook to the independent
Go package, keeping its source-verification, English-generation and retry policy.
It uses a separate collection and does not scan or import existing legacy files.
The current backend remains the default until the transition is planned; see
[memory engine integration](markdown-memory-engine.md).

## Invocation

Prefer exact user-message references when recording material from a chat:

Visible stored messages already expose their IDs to Clara in a runtime header,
for example `[clara_source session_id="conversation-id" message_id=123]`.
The system context also states the current conversation ID. Use these references
directly; no additional search/read call is needed to discover IDs already in
context. Select only the user messages containing the account, not intervening
discussion or assistant interpretations. Older messages outside the rolling
window can still be retrieved with the existing chat tools. These headers are
model-facing metadata and are not copied into original account text.

```json
{
  "playbook_id": "capture-legacy-memory",
  "inputs": {
    "sources": [
      { "session_id": "conversation-id", "message_id": 123 },
      { "session_id": "conversation-id", "message_id": 127 }
    ]
  }
}
```

Call `run_playbook` once. The default blocking call returns after verified
persistence; no status polling is needed. Explicit async acceptance remains
distinct from saving. The successful final result includes the memory ID, title, absolute file path, recording timestamp,
and `replayed` flag. Read the saved file using `read_file` at that path.

Only selected final user messages are included, in supplied order. Preparation
reads their text parts directly from the conversation files, including spoken
input transcriptions. Assistant messages, external context, tool parts, and
intervening discussion are excluded. Missing, locked, or other-user sources
fail; do not silently substitute copied text. Audio without a text account must
be transcribed first. Each original retains its actual conversation ID, message
ID, zero-based part index, and source timestamp. Storage verifies these originals
before the first save.

If no chat references are available, supply the account itself:

```json
{
  "playbook_id": "capture-legacy-memory",
  "inputs": { "account": "I remember a trip with Dimitra. Perhaps Eleni came too, but I'm unsure." }
}
```

Supply **either** `account` **or** `sources`. Playbook inputs accept ordinary structured JSON;
pass the source array directly. Unsourced accounts preserve exactly
the supplied input, but cannot verify that it matches earlier chat testimony.
Files label this distinction. The playbook declares these inputs verbatim so
literal path shorthand in a story is not expanded.

## Storage format

Files live at `~/.clara/users/<requesting-user>/legacy/memories/<opaque-id>.md`.
Titles never determine identity or destination. Each file begins with
YAML-compatible JSON frontmatter, following Clara's Markdown chat convention:

```json
{
  "format": 1,
  "id": "<opaque-record-id>",
  "type": "memory",
  "title": "A summer trip",
  "people": ["Dimitra", "Eleni"],
  "activities": ["travel"],
  "topics": [],
  "tags": ["summer"],
  "event_date": { "description": "Perhaps summer 2014" },
  "recorded_at": "2026-10-14T15:00:00.000Z",
  "sources": [],
  "capture_sha256": "<prepared-input-digest>"
}
```

Frontmatter is enclosed by `---` lines. JSON quoting safely preserves punctuation,
Unicode, and newlines in metadata. The body has **Original accounts — verbatim**
and **Organized retelling — LLM-generated** sections. Multiple selected text
parts receive separate original sections, each with attribution and a fenced
text block. Fences are longer than any backticks in the original. Text is never
trimmed or rewritten; the added newline before the closing fence is a delimiter.

Only an account and title are required. Missing people/activity/topic/tag fields
become empty arrays. Unknown event dates are omitted. An optional
`event_date.description` preserves uncertainty or approximate dates; optional
`start` and `end` accept valid YYYY, YYYY-MM, or YYYY-MM-DD bounds, only when
supported by the account. Reversed ranges are rejected. The storage-generated
`recorded_at` is not the event date.

People and activities are descriptive strings, not fabricated entity IDs.
Separate person/activity records and stable links can be added later without
changing memory IDs; this version does not create them. Source references already
connect memories to original chat evidence.

## Generated language

Original accounts remain verbatim in their source language. All generated titles,
retellings, activities, topics, tags and event-date descriptions must be English.
Names use established Latin spellings or consistent transliterations, and tags
are lowercase English words or short phrases. Quoted speech in a retelling is
translated into English; the original wording stays in the original account.
Uncertainty, competing recollections and attribution must remain intact.

The shared metadata validator rejects Greek script in every generated textual
field, including people and individual array elements, and rejects uppercase tags
before writing a file. It identifies the offending field without stripping text
or silently dropping fields. This targeted check catches the reported failure;
it does not prove that arbitrary Latin-script prose is English. Unicode English
punctuation and accented Latin names remain valid.

Changed script/prompt hashes prevent automatic resumption of a started run under
a different playbook definition. Replayed prompt output still passes the storage
validator before any new write. A failed capture is not a saved memory; do not
claim success or bypass validation by removing fields. Existing edited records
remain protected against overwrite by retries. One-time translation of existing
derived content preserves the original capture digest, not a new capture identity.

## Persistence and recovery

`legacy_memory_prepare` resolves originals without writing. The playbook sends
them to a metadata-only LLM prompt with tool execution disabled, then passes the unchanged originals and the
model metadata to `legacy_memory_store`. It finishes with the saved tool receipt.

The durable playbook run ID identifies the operation. A caller-scoped hash of
that key produces the opaque record ID; text, titles, and source IDs do not.
The prepared-input digest detects conflicting retries. Checkpoints replay
preparation and model output rather than regenerating them.

Complete files are flushed and published atomically using an exclusive hard
link, never overwriting an existing record. Files use mode 0600; new directories
use 0700. Symlink directories/files and supplied destinations are rejected.
Retries after publication but before acknowledgment return the same intact
record. Conflicting input or an edited saved file causes failure without
overwriting it. Saved originals survive later chat deletion; new captures from
deleted sources fail.

Distinct runs can save overlapping or identical accounts. Semantic reconciliation,
merging, retrieval, backfill, and training are later work. Metadata and retelling
are model interpretations: structural validation does not prove factual fidelity,
which is why original testimony remains separate.

Tests cover source selection, verbatim content, metadata, ownership, concurrent
atomic publication, write failures, and interrupted-run recovery. Playbook
integration uses mocked model responses without live inference.
