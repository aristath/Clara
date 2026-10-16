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
Original accounts can be attached to any memory. They are optional and remain in
their source language. Attach selected user-message references when available;
contextual user messages and assistant questions can help explain an account,
while unconfirmed assistant assertions are not user facts.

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

Use real runtime `clara_source` references or references returned by the chat tools.
The example IDs are placeholders. Selected original messages must be final user
messages; supporting references can select final user or visible assistant text.
Missing, locked and cross-user references are rejected. `original_account` is an
alternative for supplied testimony without usable chat references, labelled as
such. Do not pass both `original_account` and `source_messages`.

An optional `operation_id` makes identical create retries replay their receipt.
Reuse it only with identical arguments. To revise a memory, read and patch it.
There is no extra model call during publication.

## Find, read and revise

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

The memory screen supports optional category labels, editing standalone text,
viewing original accounts and source messages, and explicitly replacing or clearing
evidence. Creating a memory there accepts an optional original account. API/UI edits send the opened record's `hash` as `expectedHash`; conflicts leave
the draft available for review. The Kind filter searches the same native `kind`
field used by Clara. JSON metadata edits retain native date/reference types; the API also accepts explicit
native `taxonomies` for integrations.
