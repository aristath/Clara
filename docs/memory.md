# Memory and conversation recall

Songya supplies Clara’s long-term memory. Conversation notes, chat history,
events, todos and scratchpads keep their existing roles.

## Everyday memory

Discover `tools_list({"group":"mcp:songya"})` and follow Songya’s compact guidance.
Use the exposed `mcp__songya__…` tools:

- `save_memory`: save `text`, named `entities`, optional `topics` and event `time`.
- `save_memory` with an existing `id` and `append`: enrich that account, retaining its connections.
- `recall_memory`: connected accounts for a name, subject or record ID.
- `search_memory` with `mode:"semantic"`: memories and entities by meaning.
- `read_memory`: record prose; `view:"source"` includes Markdown metadata.
- `save_entity`, `save_topic` and `save_story`: brief identities, subjects and narratives.

Histories belong in memories. Entity descriptions identify who or what something
is. Link every relevant participant. Time describes when the experience happened;
Songya assigns creation timestamps and IDs automatically. Clara’s stable invocation
ID makes accepted writes retry-safe without model-managed keys.

Memories and stories have owners. Clara supplies the current user when omitted;
use `user:"clara"` for her own experiences. Entities and topics are shared.
Explicit user selection and `user:"all"` remain available without access restrictions.

## Automatic recall and chat search

Chat-history search remains separate and uses the existing chat tools.
Each selected source message supplies its own query. Recall searches the current
user’s and Clara’s memories, plus shared entities. Entity similarity can promote
connected memory candidates; it never expands an entity’s whole history. At most
one directly containing story supplies a passage around each selected memory.

The existing per-role limits, relevance thresholds, deduplication and context
window selection apply. Recollections retain Songya IDs, ownership, semantic
metadata, emotions, uncertainty and event times. They are projections beside their
source messages, separate from the authoritative chat transcript. Earlier selected
messages provide context for follow-up references without constructing a combined query.

A batch scans the store and loads record vectors once. Content/model/endpoint
cache keys reuse unchanged queries and records; edits become visible on subsequent
retrieval. Automatic recall accepts semantic scores only. Failures report diagnostics
and retain usable previous context for unchanged selected messages. They never
activate the legacy engine. Turning recall off does not disable deliberate MCP use.

The memory browser and recall tester use Songya. The browser supports reading,
creating and appending to memories; it does not expose legacy revisions, salience,
deduplication or deletion controls.

## Configuration and retained work

`memoryEngine` is a shared device setting: absent or `"songya"` selects Songya;
only `"legacy"` explicitly re-enables the retained engine. Restart Core after changing
it. Unrelated settings saves preserve the choice.

Songya uses the registered MCP store, normally `~/.clara/memory`. Its `config.json`
selects the embedding model and endpoint for both query and record vectors. Default:
`BAAI/bge-m3` at `http://127.0.0.1:18200/v1`; dimensions are learned. Restart the MCP
connection after changing its configuration. See [integration](markdown-memory-engine.md).

Legacy tools, capture processing, consolidation, revision and organization remain
in the codebase but inactive by default. Existing records, queues and interrupted
legacy actions remain stored for explicit follow-up. Nothing imports, replays or
remigrates them. See [legacy memory](legacy-memory.md) only when that engine is selected.
