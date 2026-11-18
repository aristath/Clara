# Memory and conversation recall

Songya supplies Clara’s long-term memory. Conversation notes, chat history,
events, todos and scratchpads keep their existing roles.

## User-specific classifications

Songya owns each user's allowed type IDs and definitions. On Songya tool
discovery, Clara reads `type_configuration` for the current speaker and uses the
returned instructions and save schemas. It supplies `type_user` on saves,
including updates that omit record ownership. A model cannot select another
classification user. Shared identities can have different types for different
users; the `user` owner of memories and stories is independent. Type settings
are edited in Songya. If those settings cannot be read, Clara reports that issue
and keeps untyped, unrelated memory work available.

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

Chat-history search remains separate and uses the existing lexical chat tools.
For automatic recall, Clara sends each selected source message to Songya's
`POST /api/recall` endpoint, batching messages with the current user's and Clara's
ownership scope. Songya owns embedding generation, thresholds, direct/connected
counts, searched/returned types and bounded relationship traversal.

Clara consumes Songya's results without applying its own relevance policy. It
retains conversation selection, stable injection deduplication and general
context-window handling. Existing recollections retain their position, ordering,
and serialized relevance metadata while their source and evidence are unchanged.
New evidence is appended after the latest selected message, including evidence
newly found through older history. A fresh match on a newer message does not move
an existing block. Changed record content is refreshed in place; deselected or
edited sources cannot retain old injections. Direct matches retain cosine similarity; connected
context retains its origin and path, without a fabricated semantic score.
Recollections remain projections beside source messages, separate from the
stored transcript. Incomplete/outage refreshes retain clearly marked previous
context for unchanged selected messages. Disabling automatic recall does not
disable deliberate MCP use.

Clara's Memory settings contain the automatic-recall switch and Songya service
URL (default `http://127.0.0.1:8664`). Retrieval controls live in **Retrieval
settings** in Songya. The HTTP client has a transport deadline beyond Songya's
shared operational deadline and propagates parent cancellation.

The **Memories** navigation link opens Songya’s standalone admin UI in a new tab,
using HTTP on the current hostname at port 8664. Record browsing, editing and
relationship management live there. Clara keeps automatic recall settings and the
Songya API and MCP integration.

## Configuration and retained work

Songya uses the registered MCP store, normally `~/.clara/memory`. Its `config.json`
selects the embedding model and endpoint for both query and record vectors. Default:
`BAAI/bge-m3` at `http://127.0.0.1:18200/v1`; dimensions are learned. Configuration is reloaded for subsequent operations. See [integration](markdown-memory-engine.md).

Songya also stores retrieval policy in that configuration. Its shared endpoint
supports all four record types and separate direct-match/connected-context limits.
The same engine prepares Songya Chat context automatically, independently of LLM
tool choice. Accepted Songya Chat turns capture retrieval configuration and results
for durable recovery. See Songya's `docs/recall.md` for the HTTP contract and exact
ordering/limit semantics.
