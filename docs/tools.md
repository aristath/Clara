# Tools

Clara exposes built-in, contextual, and configured MCP capabilities through
run-scoped discovery. The [generated tool inventory](tool-catalog.md) lists every
current built-in/contextual name and links to its schema/implementation.
Configured MCP children depend on live server discovery and are not a fixed repo catalog.

The Go [registry](../packages/core/domains/tool_registry.go) reads canonical
[tool schemas and categories](../data/tools/registry.json), applies descriptions
from [data/llm-strings.json](../data/llm-strings.json), and prepares contextual
and editable media definitions. Remaining TypeScript callers use that owner;
there is no separate UI registry. The [Go execution host](tool-jobs.md) owns
dispatch, cancellation, resource leases and result settlement. `GET /api/tools`
exposes catalog metadata and MCP status to
administration clients.

The native file callbacks reuse shared storage and the workspace owner's retained
write queue. Ordinary writes preserve links, inodes and permissions, and recover
interrupted appends without repeating accepted bytes. Identity checks apply to
the requested path and opened target. Documentation and directory reads remain
available during unrelated profile-storage outages.

Conversation message/file reads, listings, literal file searches and working-memory
read paging use the existing conversation owner. Its source observations and
unlock grants survive Go replacement; missing known storage is not an empty result.
Conversation-note writes, chat-file edits and assistant-first chat creation use
that same writer and the existing retained-write receipts. Reply loss and result
repair preserve accepted outcomes without overwriting newer edits or duplicating
an opening message. Creation keeps recipient routing and invocation-derived IDs
in Go; the remaining execution host supplies its live store scope and subscriptions.

Media listing, selected-field detail projection, related-tag discovery and video
inspection use the same native media owner as the application APIs. These tool
reads preserve their accepted results across Core replacement and later catalog
edits. Archived breathing-preset inventory remains with its current M5 owner.

Automation tool validation, rule staging, publication and result formatting use
the existing native automation owner. Prepared results survive lost replies and
Core replacement without allocating another rule or overwriting newer edits.
The execution host supplies its existing runtime scope and scheduler refresh;
source observations prevent a missing or replaced store becoming empty rules.

Original-message reader selection, privacy, paging and bookmark publication now
share the native conversation owner. Retrying an accepted page preserves newer
reader progress instead of advancing it again.

MCP presentation uses the native registry for names, descriptions and schemas.
Its native invocation path retains the connected generation and raw result before
permission rechecks and local media publication, respectively. The Go driver
dispatches physical calls through retained provider handles; existing internal
MCP consumers retain their current adapter until those callers move.

Native invocation also prepares identity-reference selection with the existing
model request builder and shared response parser. Its physical completion remains
a retained M3.4 callback; background callers use that same parser. Topic, follow-up
and notification callbacks use the conversation owner. Accepted topic mutations
are retained before the M5 autonomy timer refresh; notification publication is
retained before live subscriptions and result formatting. Missing known records
wait for repair, while canonical deletion remains authoritative.

The `subconscious-topics` group exposes `subconscious_topics` for listing, reading,
creating, updating and deleting Clara's plain Markdown autonomy topics. Each file
has its own persistent conversation and rest schedule. See [Autonomy](autonomy.md#subconscious-topics).

## Discovery and permissions

A chat run directly exposes permitted image generation/editing, presence, display, attention and private-thought termination tools, alongside `tools_list`. Its initial context already includes the compatible image models and creative choices, so image requests need no discovery or catalog lookup. Other capabilities are discovered by group. The same native dispatcher enforces permissions and retains durable execution results. Tool/playbook prompts use their permitted native schemas.

`tools_list` has one optional `group` argument. Its description includes the live
permitted group guide, and its schema enumerates those exact identifiers. Clara
can immediately call `tools_list({"group":"web"})` without searching or first
listing groups. Calling `tools_list({})` returns that guide without connecting
sources, loading schemas, or changing existing candidates. Unknown groups return
`unknown_group` and the valid guide; malformed arguments are rejected.

Built-in categories supply logical groups such as `conversation-memory`, `images`,
`documentation`, and `events`. SearXNG and Firefox share `web` with Core URL
reading. Other configured MCP sources default to `mcp:<server-name>`; optional
MCP configuration `group` assigns a lowercase capability identifier such as
`web`. The guide includes configured sources before connection and refreshes
with permissions and contextual tools.

Listing a group loads **all** its permitted tool schemas for the next step; there
is no keyword query, ranking or top-N cutoff. Only sources in that group are
connected, using the existing one-second discovery connection budget. Results
report `listed`, `partial`, or `unavailable`, a `complete` flag, and unavailable
source states. Incomplete discovery never means that the capability is absent.
The pool continues connecting in the background, and listing the group again
retries failed sources. No additional model or hosted API is required.

A new group replaces pending candidates. Model invocation clears unused
candidates at the completed-turn boundary. Invoked native tools remain exposed
for the run, including after execution errors and context rollover. Invoking a
member of a memory family or MCP group retains its permitted siblings for
preparation, writing and read-back. Planning
reads and harness execution do not consume or retain candidates. A later run
starts with the permitted direct tools and discovery.

For example, call `tools_list({"group":"documentation"})`, then call `read_doc`
with `{"path":"playbooks.md"}` using its revealed schema. Listing tools grants no additional permissions.

Go evaluates profile permissions, advanced-tool inheritance, delegated-worker restrictions,
grouping, discovery responses, visible schemas, and tool-family retention through the
existing conversations bridge. Permission defaults reuse the settings package. Each
calculation shares a normalized profile and its conversation reads; no policy cache
survives between requests.

The calling run retains selected MCP handles and discovered/used tool names.
Go owns callback dispatch and cancellation; the retained physical handle preserves
an accepted call across Go replacement. A new run starts fresh. Execution checks current
authorization again, including after an awaited MCP reconnect.

Permissions filter exact operational names before advertising. Revealing schemas does
not grant permission. Device settings contain Chat, Playbooks, Inner thoughts,
and Self-directed time permission profiles. Contextual capabilities
also require their `ToolContext` callbacks/data.

MCP names are canonical `mcp__<server>__<tool>`. Invalid/overlong/colliding names
receive deterministic hashes; raw child names are not aliases. Execution uses
the exact binding selected in discovery, so built-in and MCP names cannot route
through one another. A configured unavailable MCP remains visible with a safe
reason; opening it retries connection without disturbing healthy servers.

## Capability families

- Documentation: `list_docs` lists Clara's Markdown documentation, including
  subfolders. `read_doc({ "path": "playbooks.md" })` reads an exact listed path;
  `README.md` is the index. These read-only tools work without Advanced Tools
  and are limited to documentation files under the repository's `docs/` folder.
- Files/shell/scratchpad: file read/write/list, shell execution, paged retained
  tool output, and persistent general-purpose notes. See [scratchpads](scratchpad.md).
- Conversation memory: `conversation_memory_read`, `conversation_memory_write`
  maintain a separate file for conversational context, preferences, ideas, decisions
  and unfinished threads, with task progress when relevant. It reloads before each
  model request, including context rollover and restarts.
  See [scratchpads](scratchpad.md).
- Events/todos: dated/recurring records and dependency-aware todo CRUD.
  See [events and todos](events-todos.md).
- Automations: `automation_add`, `automation_change`, `automation_archive`,
  `automation_query`, and `automation_history`. See [automations](automations.md).
- Memory/chat: semantic memory, deterministic ID queries, previous-chat search,
  and exact message retrieval from conversation files. See [memory](memory.md).
- Images: `generate_image`, `edit_image`, `attach_image`, `view_image`. See [images](images.md).
- Videos: `generate_video`. See [videos](videos.md).
- Media library: `media_list`, `media_get`, `media_extract_frames`, `media_stitch_videos`, `media_update`, `get_available_assets_tags`, `save_media`. See [media library](media-library.md).
- Voice: host microphone discovery/capture, recorded transcription, speech,
  cloning, and breathing. See [voice](voice.md) and [breathing](breathing.md).
- Cooking: thirteen local Epicure tools. See [cooking](cooking.md).
- Models: `inner_thought_start` to start a full private thought from a foreground conversation. Mechanical identity-image selection uses `select_identity_references`. See [subconscious model](subconcious.md).
- Email: the configured Evolution MCP provides account/folder discovery, search,
  reading, sending, message organization, and attachments. Discover its current
  tools and their schemas through `tools_list`.
- Notifications/identity: messages in the web Notifications conversation and
  reviewed identity proposals. See [notifications](notifications.md) and [identity](identity.md).

Path-like strings support `@/` and `~/` after JSON parsing. This includes nested
strings and command text, not just parameters literally named `path`.
See [path expansion](path-expansion.md).

### Reading Clara's documentation

Call `list_docs({})` to get exact relative Markdown paths. Start with
`read_doc({"path":"README.md"})` for the index, or read a specific listed path
such as `playbooks.md`. Nested paths, for example `history/README.md`, work too.
`read_doc` has only `path`; it does not take an absolute path, search term, or
offset. An unknown path reports an error directing Clara back to `list_docs`.
These tools read docs only; use the appropriate authoring/file tools to edit
the feature described by a guide. Historical documents are dated evidence,
not instructions for the current system.

A long document may be presented as a bounded result with a `result_id`. Use
`read_tool_result` with that ID to read its retained content in pages; do not
assume the preview is the complete document or call the original tool repeatedly
to obtain the missing text.

## Execution policy

Native tool calls wait for their result before the next model generation.
Internal workflow prerequisites and resource ordering remain. See [tool jobs](tool-jobs.md) for policy, persistence,
resource ordering, recovery, and terminal result delivery.

## Argument normalization

Before executing built-in, contextual, or MCP tools, Clara uses the tool's input
schema to accept clear alternative representations. Numeric strings such as
`"61"` become numbers; boolean strings are case-insensitive and accept
`true`/`false`, `yes`/`no`, `on`/`off`, and `1`/`0` (also numeric `1`/`0`).
Enum values accept surrounding whitespace and capitalization differences when
there is exactly one match. Numbers and booleans become strings for string
parameters. Free text otherwise keeps its whitespace and capitalization.

Normalization also covers nested schema fields, array elements, JSON-encoded
objects and arrays, and single typed items supplied for array parameters.
Automation trigger/action fields and health-record values declare their types
so they receive the same normalization.
Opaque metadata and fields without a declared schema retain their values.
Union parameters keep already-valid representations; conflicting conversions
are left to the tool's validator. No missing arguments are invented. Existing
validation still rejects invalid IDs, malformed numbers, impossible dates,
unknown enums, and unmet dependencies.

## Memory Tools

Songya’s `mcp:songya` group supplies long-term memory tools and compact usage
guidance. Use `save_memory` for accounts, `id` plus `append` for enrichment,
`recall_memory` for connected accounts, and `search_memory(mode:"semantic")` for
meaning-based retrieval. Memories link to brief entities and shared topics.
The current user is supplied automatically; Clara’s own accounts use `user:"clara"`.
See [memory](memory.md).

## URL reading and scratchpad

`read_url` calls the [Rust URL summarizer](../apps/url-summarizer/README.md)
configured by `urlSummarizerBaseUrl`. That app owns fetching, extraction,
summarization, and cache. Existing summaries are returned by default; pass
`include_content: true` for extracted Markdown as well. Without a summary,
extracted content is returned by default. PDF extraction uses Poppler, without OCR.
Call it with `{"url":"https://example.com/article","include_content":true}`.
Optional `refresh: true` requests a fresh fetch instead of the normal cached
result. Returned metadata includes the requested/final URL, cache status, HTTP
extraction status, method, and content length; a tool success does not by itself
make the page's claims verified facts.

Scratchpad tools operate below `~/.clara/scratchpad/<user-id>/`, reject absolute
paths and traversal segments, and retain working notes until explicitly changed or removed.
The [playbook pipeline](playbooks.md) stores definitions and run artifacts
separately from scratchpad files. Durable events, memories, rules, identity, and tool artifacts have
separate owners; see [storage](storage.md).

## Execution and retained output

Tool errors are returned to the model for correction. Native arguments are
normalized against the declared schema before the domain validator runs.
Successful `ToolResult` objects can carry structured data, artifacts, and saved
image/audio assets; attachments are persisted independently of assistant prose.

Full results stay in the canonical job/iteration ledger or managed result storage.
All model-facing paths use bounded views and durable session-owned references.
`read_tool_result` requires the active chat session and reads bounded pages of output,
arguments, external receipts, or recovery manifests. Managed files remain pinned
while their conversation or workflow is unfinished. See [chat](chat.md#overflow-recovery-and-large-tool-output).

For a retained result, call
`read_tool_result({"result_id":"the-returned-reference","offset":0,"max_chars":4000})`
and continue with the response's `data.nextOffset` until it is null. References
are scoped to their owning session. For a file on disk instead, use
`read_file({"path":"/absolute/path","offset":0,"max_chars":4000})` and follow
that result's `data.nextOffset`. These offsets count Unicode characters; a
recovery-manifest result explicitly reports `offsetUnit: "jobs"` instead.
Both readers accept at most 16000 characters per request, with additional
model-output bounds. `write_file` replaces the file by default or appends with
`append: true`; create its parent directory separately before writing.
`write_file` waits for completion before reading, validating, or running the newly written file.
`list_directory` requires `path` and returns a text listing of immediate names;
it has no recursive or pagination argument.

`read_file` and `list_directory` are available without enabling Advanced Tools.
The per-chat “file writes and shell” toggle gates `write_file` and `run_shell`;
it starts off in new chats. Explicit tool-permission denials still apply to all
four tools. Delegated chat workers inherit their source chat's toggle, while
private thinking profiles retain their default file-write and shell denials.

Host shell/file capabilities use the Clara service owner's OS authority.
`run_shell` has a 30-second default timeout; explicit `timeout` seconds are
floored/clamped to 0–3600, and 0 disables its timeout. Its stdout/stderr buffer
is bounded to 8 MiB. The working directory is explicit `cwd` or the process
default, not automatically the user's workspace preference. Nonzero exit status
is failure; use the exit/result fields rather than assuming captured text means success.

## Reusable playbook pipelines

`list_playbooks`, `run_playbook`, and `read_playbook_run` discover, execute, and
inspect reusable pipelines. They do not create or edit definitions.
The [Playbooks UI](playbooks.md) edits Markdown definitions and folder orchestrators;
[the playbook queue](playbook-queue.md) owns explicit execution, history, and recovery.

## Contextual tools

[ToolContext](../src/lib/server/tools/types.ts) can carry cancellation `signal`,
`skills`, `sessionId`, and `agentRunner`.

- `spawn_agent` sends only the literal prompt and optional named Markdown
  instructions, with no tools or Clara context.
- `spawn_clara_agent` requires `agentRunner` and provides the full Clara worker,
  including optional additional `system_prompt` instructions.
- `consult_magi` runs three isolated reviewers sequentially and submits their
  complete responses to an isolated MAGI aggregator.
- `load_skill` requires a nonempty enabled skill list; it returns the selected instructions.
- `read_identity` lists the calling voice's SOUL module names and ordering by default;
  an explicit `modules` selection returns only those module texts. It can also read
  the active profile's USER text. Reading is optional before proposing changes,
  and versioning is internal. It needs no agent runner.
- `propose_identity_edit` requires `agentRunner`; an approved MAGI verdict creates
  a new identity version. SOUL module and JSON ordering changes are one reviewed
  proposal; MAGI receives that voice's complete before/after definition automatically.
  Logical filenames route automatically to independent foreground or
  `-SUBCONSCIOUS.md` physical files; neither voice can edit the other's modules.
  Rejected/error verdicts do not save the proposal. See [SOUL modules](soul-modules.md).

Chat constructs skill/agent context. The soul pipeline supplies focused reviewed
agent calls. Automation `ask_clara` reasons without tools; it does not execute
playbook prompt/MAGI steps.

## MCP tools

MCP servers are configured in settings:

```json
{
  "mcpServers": [
    {
      "name": "local-tools",
      "title": "Local tools",
      "description": "Work with local project data",
      "command": "npx",
      "args": ["-y", "example-mcp-server"]
    }
  ]
}
```

Remote MCP servers that speak streamable HTTP can be configured directly with
headers. Header values are saved literally in the settings JSON:

```json
{
  "mcpServers": [
    {
      "name": "wallet",
      "transport": "http",
      "url": "https://mcp.wallet.budgetbakers.com",
      "headers": {
        "Authorization": "Bearer YOUR_TOKEN"
      }
    }
  ]
}
```

Stdio server process inputs, such as a SearXNG endpoint or D-Bus session address,
remain in that server's `env` object in the settings JSON. Clara passes those
explicit values to the external process. It does not read configuration from
its shell environment or expand `.env` placeholders. The settings editor
preserves these inputs when editing a server's name, command, or description.

HTTP adapters that expose Clara's `/tools` and `/call` shape use
`"transport": "http-adapter"`.

Browser automation is provided through the configured Firefox MCP server rather
than built-in browser tools. The server's raw child names include `new_page`,
`take_snapshot`, `click_by_uid`, `fill_by_uid`, `screenshot_page`,
`list_console_messages`, and `list_network_requests`; Clara sees and calls their
canonical `mcp__<server>__<tool>` names.

MCP tool and parameter descriptions reach the model, with Clara description
overrides applied where configured. Group discovery also returns each connected
server's initialization instructions.

The [Go MCP client](../packages/mcp-client) uses the official Go SDK and owns one leased connection generation per configured server. Title-only or description-only edits reuse the existing connection. An operational edit creates a replacement connection for new runs while active runs drain the previous generation. Removing a server follows the same drain-before-close rule.

Unavailable configured MCP parents remain visible with a safe status and reason such as `authentication_failed`, `connection_refused`, or `timeout`. Exploring or directly revealing one retries that server every time; healthy servers are unaffected. Raw connection messages and credentials are not placed in model context.

Execution uses the binding selected during discovery, so a built-in and an MCP child cannot accidentally route through each other's registry.

Connection recovery does not repeat tool calls. If a dispatched call loses its reply,
its outcome is reported as unknown. Check what happened before deliberately repeating the action.
Caller cancellation stops that caller's request or wait without cancelling a shared
connection attempt or closing a healthy connection used by other callers.

## Exposed and discoverable tools

Settings -> Tools keeps access checkboxes and a separate Exposed/Discoverable
switch for each tool and agent profile. Exposed tools include their full function
schema from the first model request. Discoverable tools use the existing
`tools_list` flow; discovery or prior use can retain them in later requests.
Denied tools remain unavailable regardless of exposure. Disabling access retains
the exposure choice, and re-enabling access restores that choice.

Exposure overrides live beside access settings at
`toolPermissions.profiles.<profile>.exposure`, mapping canonical tool names to
`exposed` or `discoverable`. Missing overrides preserve the existing defaults;
MCP tools remain discoverable by default. Older clients that omit exposure keep
saved choices. An explicit empty map clears overrides.

Exposed MCP tools use the same connections, permissions, argument schemas,
execution receipts and recovery as discovered tools. Core prepares selected
servers before the first request and includes each selected server's guide once
in an exposed tool description. Songya also loads the selected user's type
instructions and write schemas first. A direct call does not expose the rest of
its server's tools. Unavailable servers do not block unrelated chat tools.
