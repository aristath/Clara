# Tools

Clara exposes built-in, contextual, and configured MCP capabilities through
run-scoped discovery. The [generated tool inventory](tool-catalog.md) lists every
current built-in/contextual name and links to its schema/implementation.
Configured MCP children depend on live server discovery and are not a fixed repo catalog.

The thin [registry](../src/lib/server/tools/registry.ts) composes domain tool
modules, checks duplicate names, and applies descriptions from
[data/llm-strings.json](../data/llm-strings.json). Definitions and execution do not
belong in a separate UI-owned registry. `GET /api/tools` exposes catalog metadata
and MCP status to administration clients.

## Discovery and permissions

A run initially exposes `tool_search` plus permitted tools marked **Common** in
Settings > Tools. Chat sessions also keep permitted conversation bookkeeping,
working-memory, chat-file, scratchpad, and retained-output tools immediately
available. These runtime defaults supplement the user's Common selections.
The Chat checkbox controls permission; Common controls immediate
exposure. Common does not override permissions or the session's advanced-tools
toggle. Existing settings default to no common tools; the user selects them.

System context also includes a JSON array of all currently available, permitted
tool names, without descriptions or schemas for those tools. This array
refreshes with the live bindings before each model request, including after
context rollover. Clara can choose a name directly and search it to load its full schema.

`tool_search` accepts a capability query and optional `limit` (1–10, default 5).
Exact tool identifiers take precedence over keyword matching. An explicitly named
disabled tool returns an unavailable reason without exposing its schema. Natural-language
queries use focused keywords that must match together; local SQLite FTS5 BM25 ranks
matches across permitted tool names, descriptions, categories, and server names.
Search reports `matched`, `no_match`, or `unavailable`, and can return fewer tools
than the requested limit. Matching configured MCP sources get one connection
attempt with a one-second wait budget before searching their live catalogues;
failed or still-connecting sources are reported alongside local results. The pool
continues connecting in the background. Common MCP sources use the same bounded
initialization, and tool definitions refresh before each model request. No
additional model or hosted Anthropic API is required.

The result lists matching tool metadata, and those tools' full schemas become
available on the next model step. Subsequent searches replace pending candidates
instead of accumulating them. When a completed model step invokes a discovered
candidate, the unused candidates are cleared; a step that invokes none does not
consume them.
Only invoked tools remain exposed during the run, including after execution errors
and context rollover. Common tools remain visible, and a later run starts with
Common tools again. Planning reads do not consume candidates; both execution loops
advance exposure at the completed model-turn boundary.
System instructions explain that the visible tools are a subset and direct Clara
to search before concluding a capability is unavailable.

For example, call `tool_search` with `{"query":"read_doc"}`, then call `read_doc`
with `{"path":"playbooks.md"}` using the revealed schema. Prefer an exact name
when you know it; otherwise use a short focused query such as `"media list"`.
Do not guess a tool's arguments from its name. If search returns `no_match`,
try a focused synonym; if it returns `unavailable`, inspect the reported reason
rather than claiming the capability does not exist.

`capability_groups`, `capability_tools`, and `capability_tool_reveal` remain executable
for historical calls but are not advertised. Group listings return metadata without
opening schemas; an individual reveal temporarily exposes only the selected tool.
[tool-exposure.ts](../src/lib/server/chat/tool-exposure.ts) is the source of truth.

Permissions filter exact operational names before binding. Revealing schemas does
not grant permission. Device settings contain Chat and Playbooks permission
profiles; durable autonomy runs reuse Chat permissions. Contextual capabilities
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
  model request, including context rollover and restarts. No goal is required.
  See [scratchpads](scratchpad.md).
- Events/todos: dated/recurring records and dependency-aware todo CRUD.
  See [events and todos](events-todos.md).
- Automations: `automation_add`, `automation_change`, `automation_archive`,
  `automation_query`, and `automation_history`. See [automations](automations.md).
- Memory/chat: semantic memory, deterministic ID queries, previous-chat search,
  and exact message retrieval from conversation files. See [memory](memory.md).
- Images: `generate_image`, `edit_image`, `attach_image`, `view_image`. See [images](images.md).
- Comic strips: `generate_comic_strip`, `comic_strip_get`. See [comic strips](comic-strips.md).
- Videos: `generate_video`, `generate_clara_animation`. See [videos](videos.md).
- Media library: `media_list`, `media_get`, `media_update`, `get_available_assets_tags`, `save_media`. See [media library](media-library.md).
- Voice: host microphone discovery/capture, recorded transcription, speech,
  cloning, and breathing. See [voice](voice.md) and [breathing](breathing.md).
- Cooking: thirteen local Epicure tools. See [cooking](cooking.md).
- Models: `call_slm` for general text tasks through the inference-router `slm` alias. See [small language model](slm.md).
- Email: the focused Himalaya command set and reply/tag helpers.
  See [Himalaya](himalaya.md).
- Phone: approved notification/contact/context/health reads and durable reviewed
  device commands. The [Android guides](README.md#android-companion) describe each boundary.
- Notifications/status/identity: durable alerts, visible assistant status, and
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

Operational tool schemas also carry runtime-owned `_execution` controls for
wait/async completion and prerequisite job IDs. An accepted detached job is not
a completed action. See [tool jobs](tool-jobs.md) for policy, persistence,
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

Clara exposes one Markdown memory interface. All four tools require `wait`
execution: they return the completed result, and an explicit async override is
rejected. The runtime advertises only `wait` for their execution mode.

- `memory_record` reads selected complete records or creates, patches and deletes
  memories of any category. Creation saves directly without semantic deduplication.
  Patch/delete require the hash from the record Clara inspected.
- `memory_query` lists or searches compact candidates using structured taxonomy
  filters or lexical, semantic and hybrid ranking. Read selected IDs with
  `memory_record` when complete content is needed.
- `memory_vocabulary` returns taxonomy names, or paginated values and record
  counts for an explicitly requested taxonomy.
- `memory_graph` traverses explicit links and taxonomy references.

`memory_query` defaults to 50 candidates per page, with `query.limit` from 1 to
50 and nonnegative `query.offset` (default 0). The result puts `total`, `returned`,
`offset`, `limit` and `next_offset` before candidate bodies. Follow `next_offset`
with the same mode, filters and limit; null means the last page.
Earlier offsets revisit previous pages. Invalid pagination is rejected.

All four tools use one configured memory collection. Filter the `memory_type`
taxonomy for any useful value, such as `user-history`, or omit it to search all memories.
`memory_record` optionally attaches original accounts using `source_messages`
and optional `context_messages`; no playbook or additional model call is needed.
Taxonomy names refresh in context; values are fetched only when requested.
Ranked results do not establish completeness. See [user-history capture](user-history.md).

Example structured query:

```json
{
  "query": {
    "all": [{ "taxonomy": "domain", "op": "eq", "value": { "type": "text", "text": "garden" } }],
    "limit": 50,
    "offset": 0
  }
}
```

All memories can be read, created, revised and deleted. Categories are optional
and extensible; no category is assigned by default. `memory_record` reads return
standalone text and attached originals separately. Body-only patches keep evidence;
explicit evidence arguments replace it, and `original_account: null` clears it.
The shared storage adapter serves the memory UI, HTTP APIs, automatic recall and
internal callers.
Reminders and calendar operations use the Events/Todos tools; remembered facts
may carry typed time values.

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
`write_file` defaults to async. Add `_execution: {"mode":"wait"}` or wait for
its accepted job before reading, validating, or running the newly written file.
`list_directory` requires `path` and returns a text listing of immediate names;
it has no recursive or pagination argument.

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

- `spawn_agent` requires `agentRunner`; it accepts a prompt and optional named
  agent/custom system prompt.
- `load_skill` requires a nonempty enabled skill list; it returns the selected instructions.
- `propose_identity_edit` requires `agentRunner`; an approved MAGI verdict creates
  a new identity version. Rejected/error verdicts do not save the proposal.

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
headers. Header values support `${ENV_VAR}` placeholders resolved from the
Clara process environment or the ignored repo `.env` file:

```json
{
  "mcpServers": [
    {
      "name": "wallet",
      "transport": "http",
      "url": "https://mcp.wallet.budgetbakers.com",
      "headers": {
        "Authorization": "Bearer ${BUDGETBAKERS_MCP_TOKEN}"
      }
    }
  ]
}
```

Older local HTTP adapters that expose Clara's `/tools` and `/call` shape use
`"transport": "http-adapter"`.

Browser automation is provided through the configured Firefox MCP server rather
than built-in browser tools. The server's raw child names include `new_page`,
`take_snapshot`, `click_by_uid`, `fill_by_uid`, `screenshot_page`,
`list_console_messages`, and `list_network_requests`; Clara sees and calls their
canonical `mcp__<server>__<tool>` names.

The MCP pool owns one leased connection generation per configured server. Title-only or description-only edits reuse the existing connection. An operational edit creates a replacement connection for new runs while active runs drain the previous generation. Removing a server follows the same drain-before-close rule.

Unavailable configured MCP parents remain visible with a safe status and reason such as `authentication_failed`, `connection_refused`, or `timeout`. Exploring or directly revealing one retries that server every time; healthy servers are unaffected. Raw connection messages and credentials are not placed in model context.

Execution uses the binding selected during discovery, so a built-in and an MCP child cannot accidentally route through each other's registry.

## Inline shortcodes

Clara can define her own response elements with JSON files in `@/shortcodes/`.
See [Inline shortcodes](shortcodes.md) for recipe management, defaults, recovery,
and execution receipts.
