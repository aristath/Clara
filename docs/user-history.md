# Personal accounts in memory

Clara uses the same memory tools for every memory. `memory_type` is an optional,
open taxonomy. `user-history` is a useful label for a user's personal life accounts;
other values can describe other purposes. There is no default category, fixed list,
or category-dependent restriction on reading, creating, editing or deleting.
The decisions about when to remember and how to categorize belong in SOUL, where
Clara can refine them as needs change.

## Save from the discussion

Clara composes compact standalone text using context she already understands.
Resolve people, pronouns, places and timing, retaining uncertainty and corrections.
Original accounts remain in their source language. Ordinary conversation and
message backfill attach relevant user wording automatically; advanced capture can
select explicit source messages.
contextual user messages and assistant questions can help explain an account,
while unconfirmed assistant assertions are not user facts.
Titles are optional. English summaries remain useful, but exact names and preferred
spellings are preserved in any script. There is no Latin-only validation. Original
accounts remain distinct from Clara's summary and contextual references.

```json
{
  "action": "create",
  "record": {
    "title": "Aristeidis’s first impression of Daphne",
    "body": "Before they met, Aristeidis saw Daphne’s Bumble profile, thought wow, and spontaneously super-liked her without a plan.",
    "taxonomies": {
      "memory_type": [{ "type": "text", "text": "user-history" }],
      "people": [
        { "type": "text", "text": "Aristeidis" },
        { "type": "text", "text": "Daphne" }
      ]
    }
  },
  "source_messages": [{ "session_id": "conversation-id", "message_id": 123 }],
  "context_messages": [{ "session_id": "conversation-id", "message_id": 120 }]
}
```

Use real runtime `message_source` references or references returned by the chat tools.
The example IDs are placeholders. Selected original messages must be final user
messages; supporting references can select final user or visible assistant text.
Missing, locked and cross-user references are rejected. `original_account` is an
alternative for supplied testimony without usable chat references, labelled as
such. Do not pass both `original_account` and `source_messages`.

An optional `operation_id` makes identical create retries replay their receipt.
Reuse it only with identical arguments. To revise a memory, read and patch it.
There is no extra model call during publication.
The create response supplies its `id`, path and hash under `data`. The text in
`record.body` is the memory Clara composed; source references attach verbatim
evidence but do not generate or improve that text. Include names and context
needed to understand it without reopening the conversation.

## Find, read and revise

Ordinary `memory_search` searches all memories. `memory_read` returns the summary
and original accounts, and `memory_update` preserves previous evidence while
attaching the current correction. Revision checks are internal. The advanced
`memory_query` searches all memories by default. Its `memory_types` array carries
any `memory_type` assignments, including none. Use optional typed filters to narrow
results. Excerpts and automatic recall show the standalone memory, labelled with
its categories when present. `memory_record` reads provide standalone text,
attached `original_accounts`, and source references without requiring Clara to
interpret the storage format.

All memories are editable. Read the current hash before patching or deleting.
A body-only patch changes the standalone text and keeps attached evidence. Body
arguments are literal text, including arbitrary Markdown headings or examples of
memory documents; callers never need to construct or escape a storage format.
Taxonomies, sources and metadata can also be revised. Supplying `source_messages`,
`context_messages` or `original_account` on a patch replaces the complete evidence
attachment; include all original and contextual references to retain. Set
`original_account` to null to clear attached evidence. A hash conflict requires
rereading and reconsidering the edit, not blindly overwriting a newer version.

For example, after `memory_record({"action":"read","ids":["returned-id"]})`,
use the item's returned hash to revise only the standalone text:

```json
{
  "action": "patch",
  "ids": ["returned-id"],
  "expected_hash": "hash-from-read",
  "record": { "body": "Complete corrected standalone memory, with the needed context." }
}
```

To clear attached evidence deliberately, use the same patch shape with
`"record": {}` and top-level `"original_account": null`. To replace evidence,
pass the full intended `source_messages` and `context_messages` selections;
omitted selections are not automatically kept once evidence replacement is
requested. A source selection must be nonempty; use the explicit clear operation
instead of an empty `source_messages` array. Arguments and result shapes are
covered in the [memory tool guide](memory.md#read-create-patch-or-delete-with-memory_record).

The configured collection determines visibility of the saved memory, including
its attached text. Source-chat access checks validate the capture; they do not
make a record in the shared collection private to the capturing chat profile.

The memory screen supports optional category labels, editing standalone text,
viewing original accounts and source messages, and explicitly replacing or clearing
evidence. Creating a memory there accepts an optional original account. API/UI edits send the opened record's `hash` as `expectedHash`; conflicts leave
the draft available for review. The Kind filter searches the same native `kind`
field used by Clara. JSON metadata edits retain native date/reference types; the API also accepts explicit
native `taxonomies` for integrations.
