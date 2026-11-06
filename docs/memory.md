# Memory and conversation recall

Songya supplies Clara’s long-term memory. Conversation notes, chat history,
events, todos and scratchpads keep their existing roles.

## Everyday memory

Discover `tools_list({"group":"mcp:songya"})` and follow Songya’s compact guidance.
Use the exposed `mcp__songya__…` tools:

- `prepare_memory`: find existing memories, entities and topics before every save.
- `save_memory`: save text, event time and relations, including new named targets in the same call.
- `save_memory` with an existing `id` and `append`: enrich that account, retaining its connections.
- `recall_memory`: connected accounts for a name, subject or record ID.
- `search_memory` with `mode:"semantic"`: memories and entities by meaning.
- `read_memory`: record prose; `view:"source"` includes Markdown metadata.
- `save_entity`, `save_topic` and `save_story`: brief identities, subjects and narratives.

Histories belong in memories. Entity descriptions identify who or what something
is. Memories hold events, experiences, facts or preferences; entities identify particular
things, topics connect subjects, and stories compose memories in reading order.
Save snippets immediately. Extend existing memories, correct changed facts, or
create connected memories for distinct events. Link every relevant participant.
Time describes when the experience happened;
Songya assigns creation timestamps and IDs automatically. Clara’s stable invocation
ID makes accepted writes retry-safe without model-managed keys.

Use structured event dates as well as prose. Combine exact dates, relative timing
and known related events into supported bounds; preserve temporal wording and the
basis of inferred bounds without inventing an exact date. Keep separately dated
events in separate connected memories. Omitted time components stay intact on
update; explicit null clears a component, and `time:null` clears all three.

For `save_memory`, compare `outcome`, `changed_fields` and the returned content/time
with the intended facts. `status:"committed"` establishes durability; `unchanged`
means no fields changed and does not advance the memory timestamp. Do not claim
new facts were saved or repeat the same unchanged call.

Memories and stories have owners. New records default to the current user;
updates preserve ownership unless a user is supplied. Use `user:"clara"` for her
own experiences. Entities and topics are shared.
Ownership identifies the collection, while entity links identify who or what a
memory concerns. Reflection on another person’s experience does not make Clara a
participant. Explicit user selection and `user:"all"` remain unrestricted.

All connections use `relations: [{type,target}]`: after, caused_by, part_of,
related_to or possibly_same_as. Reverse connections are derived. Stories list
related_to links to memories/stories in reading order. Event time has nullable
date, earliest and latest fields: an exact date or open/closed bounds. “After
2024” uses earliest:"2024-01-01" and latest:null. Creation/update times are automatic.

## Automatic recall and chat search

Chat-history search remains separate and uses the existing chat tools.
Each selected source message supplies its own query. Recall searches the current
user’s and Clara’s memories, plus shared entities. Entity similarity can promote
connected memory candidates; it never expands an entity’s whole history. At most
one directly containing story supplies a bounded introduction and neighboring events.

The existing per-role limits, relevance thresholds, deduplication and context
window selection apply. Recollections retain Songya IDs, ownership, semantic
metadata, emotions and event times. They are projections beside their
source messages, separate from the authoritative chat transcript. Earlier selected
messages provide context for follow-up references without constructing a combined query.

A batch scans the store and loads record vectors once. Content/model/endpoint
cache keys reuse unchanged queries and records; edits become visible on subsequent
retrieval. Automatic recall accepts semantic scores only. Failures report diagnostics
and retain usable previous context for unchanged selected messages. Turning recall off does not disable deliberate MCP use.

The **Memories** navigation link opens Songya’s standalone admin UI in a new tab,
using HTTP on the current hostname at port 8664. Record browsing, editing and
relationship management live there. Clara keeps automatic recall settings and the
Songya API and MCP integration.

## Configuration and retained work

Songya uses the registered MCP store, normally `~/.clara/memory`. Its `config.json`
selects the embedding model and endpoint for both query and record vectors. Default:
`BAAI/bge-m3` at `http://127.0.0.1:18200/v1`; dimensions are learned. Restart the MCP
connection after changing its configuration. See [integration](markdown-memory-engine.md).
