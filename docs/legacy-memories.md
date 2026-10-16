# Personal legacy memories

The bundled `capture-legacy-memory` playbook saves one compact, standalone personal
memory composed by Clara in the discussion. Saving is deterministic: there is no
second LLM call, SLM call, agent, or generation fallback. An explicit request to
record a memory needs no additional confirmation.

The legacy collection belongs to the requesting user and is separate from ordinary
semantic memories, chats, temporary artifacts, source code, and USER identity notes.
Use the configured backend; do not write inactive historical copies. The Markdown
engine integration is described in [memory engine integration](markdown-memory-engine.md).

## Compose before saving

Clara uses the discussion she already understands to supply `metadata.title` and
required `metadata.memory`. The memory must make sense without opening its chat:
resolve the narrator, pronouns, people, places, events, and relevant timing from
supported context. Keep meaningful details, uncertainty, corrections, and competing
recollections. Avoid sentence-by-sentence paraphrase, filler, invented motives,
unsupported interpretations, and repetitive attribution. There is no arbitrary word
limit; use the space the account needs without duplicating the conversation.

For example, when the discussion establishes Daphne and Bumble, “I saw her, thought
wow, and super-liked her” can become “Before they met, Aristeidis saw Daphne’s profile
on Bumble, thought ‘wow,’ and spontaneously super-liked her, without a plan.”

All composed writing is English, with established Latin spellings or consistent
transliterations for names. Translate quoted speech in the memory; preserve the
original testimony in its source language. Metadata may include `people`,
`activities`, `topics`, `tags`, and `event_date`. Use useful retrieval concepts and
appropriate existing vocabulary. Do not pad arrays with sentence fragments such as
“said it” or “self-report.” Optional arrays may be empty. Tags are lowercase English.

`event_date` has a required English `description` and optional `start`/`end` in
YYYY, YYYY-MM, or YYYY-MM-DD form. Preserve approximate dates and uncertainty; never
invent precision or substitute the recording timestamp for the event date.

## Invocation and provenance

Visible stored messages expose runtime source headers such as
`[clara_source session_id="conversation-id" message_id=123]`. Use their exact IDs
directly. There is no need to search for IDs already visible in the conversation.
Read older discussion with the existing chat tools when needed; never invent IDs.

```json
{
  "playbook_id": "capture-legacy-memory",
  "inputs": {
    "metadata": {
      "title": "Aristeidis’s first impression of Daphne on Bumble",
      "memory": "Before they met, Aristeidis saw Daphne’s profile on Bumble, thought ‘wow,’ and spontaneously super-liked her, without a plan.",
      "people": ["Aristeidis", "Daphne"],
      "topics": ["relationship beginnings"],
      "tags": ["bumble", "first impressions"]
    },
    "sources": [{ "session_id": "conversation-id", "message_id": 123 }],
    "context_sources": [{ "session_id": "conversation-id", "message_id": 120 }]
  }
}
```

`inputs.sources` selects the original user accounts. Only the selected final user
text parts are preserved, in supplied order and verbatim, including transcribed
speech. Assistant messages, tool parts, external context, and intervening discussion
are not original testimony. Audio without text must be transcribed first.

Optional `inputs.context_sources` selects additional final user or assistant messages
used to understand the account. Preserve references to the context actually used,
not the entire conversation. Assistant questions can clarify what a user answered;
unconfirmed assistant assertions cannot become facts about the user. Prefer direct
user support for contextual facts, including corrections to assistant assumptions.

Context references store role, conversation/message/part identity, source timestamp,
and a SHA-256 fingerprint of visible text. They do not copy the surrounding exchange
into the record. Assistant reasoning and embedded tool calls are excluded. This
provenance establishes what was consulted, not independent factual confirmation.

Call `run_playbook` once with ordinary structured JSON. It serializes the inputs and
blocks until verified persistence; no status polling is needed. The receipt contains
the ID, title, path, recording timestamp, and `replayed` flag. Only claim success
when the operation succeeds. All content inputs are verbatim, so path shorthand
inside the memory or account stays literal.

For explicitly supplied testimony without available chat references, use `account`
instead of `sources`, and still supply completed `metadata`:

```json
{
  "playbook_id": "capture-legacy-memory",
  "inputs": {
    "account": "I remember a trip with Dimitra. Perhaps Eleni came too, but I’m unsure.",
    "metadata": {
      "title": "An uncertain trip with Dimitra",
      "memory": "Aristeidis recalls a trip with Dimitra but is unsure whether Eleni also came.",
      "people": ["Aristeidis", "Dimitra", "Eleni"]
    }
  }
}
```

Supply `account` or `sources`, never both. Unsourced testimony is explicitly labelled
and is not claimed to match chat evidence. Genuine contextual references may still
be supplied separately.

## Deterministic capture and storage

The playbook passes selections to `legacy_memory_prepare`, which reads originals
and prepares role-labelled context fingerprints. It passes these unchanged with
Clara’s completed metadata to `legacy_memory_store`. No prompt step remains.
Storage validates the content structure and language guards, verifies selected
originals and context against the requesting user’s accessible final messages,
and publishes atomically. Missing, locked, altered, or other-user sources fail;
never silently substitute copied text or discard context to bypass verification.
Structural validation cannot prove that the composed memory is factually supported;
Clara is responsible for grounding its wording in the discussion.

Markdown-engine records live at
`~/.clara/users/<requesting-user>/legacy/memory-engine/records/<opaque-id>.md`.
The older backend, when selected, uses `legacy/memories/<opaque-id>.md`. Each uses
JSON frontmatter and a body ordered as:

1. Title and **Memory**: the required standalone text.
2. **Original accounts — verbatim**: separately attributed, safely fenced accounts.
3. **Context references**, when supplied: role-labelled message references.

The standalone text is stored once in the body. In the engine, original references
retain their existing shape in `sources`; additional references have `kind: "context"`,
`role`, and `sha256`. The older backend uses a separate `context_sources` frontmatter
field. Context text itself is not stored. Typed metadata maps into native taxonomies,
and recording and event times remain distinct.

`memory_query` keeps native filtering and ranking, then returns the complete standalone
text in each legacy hit’s `excerpt`, with correct body line numbers. Ordinary memories
are unaffected. Full records and originals remain available through `memory_record`.
Lexical and semantic indexes include the standalone section through the existing body
indexing; semantic embeddings happen during recall, never during capture.

## Retries, existing records, and recovery

The durable playbook run ID scopes the operation to the requesting user; titles and
account contents do not choose identity or destination. Identical operation retries
return the intact saved record. Conflicting input or edited content is never overwritten.
Source verification precedes first publication; an identical durable replay can succeed
after the source chat has been deleted. Separate runs may save identical accounts;
there is no automatic semantic merging or deduplication.

Files retain private permissions, symlink protection, exclusive atomic publication,
and durability flushing through the selected storage implementation. Changed playbook
hashes prevent resuming old checkpoints under the new contract. Old source-only calls
must be explicitly resubmitted with a completed memory; they do not trigger hidden
inference. Existing records remain readable without conversion. Do not automatically
reinterpret old retellings or silently overwrite records from an interrupted old run.

A contextual rewrite of existing data is a separate, backed-up maintenance operation:
read the referenced discussion, compose grounded standalone memories and useful metadata,
and patch with each record’s current hash. Preserve IDs, originals, original source
references, creation/recording times, and historical capture identities. Add genuine
context references as needed, keep a before/after report, and never dual-write inactive
historical copies or restore previously deleted records.
