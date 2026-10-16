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
Settings > Tools. The Chat checkbox controls permission; Common controls immediate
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

The result lists matching tool metadata, and only those tools' full schemas become
available on the next model step. Unused candidates expire when that model step
finishes; subsequent searches replace candidates instead of accumulating them.
Only invoked tools remain exposed during the run, including after execution errors
and context rollover. Common tools remain visible, and a later run starts with
Common tools again. Planning reads do not consume candidates; both execution loops
advance exposure at the completed model-turn boundary.
System instructions explain that the visible tools are a subset and direct Clara
to search before concluding a capability is unavailable.

`capability_groups`, `capability_tools`, and `capability_tool_reveal` remain executable
for historical calls but are not advertised. Group listings return metadata without
opening schemas; an individual reveal temporarily exposes only the selected tool.
[tool-exposure.ts](../src/lib/server/chat/tool-exposure.ts) is the source of truth.

Permissions filter exact operational names before binding. Revealing schemas does
not grant permission. Device settings contain chat/autonomy profiles; current
durable autonomy runs reuse normal chat permissions. Contextual capabilities
also require their `ToolContext` callbacks/data.

MCP names are canonical `mcp__<server>__<tool>`. Invalid/overlong/colliding names
receive deterministic hashes; raw child names are not aliases. Execution uses
the exact binding selected in discovery, so built-in and MCP names cannot route
through one another. A configured unavailable MCP remains visible with a safe
reason; opening it retries connection without disturbing healthy servers.

## Capability families

- Files/shell/scratchpad: file read/write/list, shell execution, paged retained
  tool output, and persistent general-purpose notes. See [scratchpads](#url-reading-and-scratchpad).
- Conversation memory: `conversation_memory_read`, `conversation_memory_write`
  maintain a separate file for conversational context, preferences, ideas, decisions
  and unfinished threads, with task progress when relevant. It reloads before each
  model request, including context rollover and restarts. No goal is required.
  See [scratchpads](#url-reading-and-scratchpad).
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
- Email: the complete Himalaya native command catalog and process/reply helpers.
  See [Himalaya](himalaya.md).
- Phone: approved notification/contact/context/health reads and durable reviewed
  device commands. The [Android guides](README.md#android-companion) describe each boundary.
- Notifications/status/identity: durable alerts, visible assistant status, and
  reviewed identity proposals. See [notifications](notifications.md) and [identity](identity.md).

Path-like strings support `@/` and `~/` after JSON parsing. This includes nested
strings and command text, not just parameters literally named `path`.
See [path expansion](path-expansion.md).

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

`remember_memory`, `search_memories`, `list_memories`, `update_memory`, and
`delete_memory` operate through the configured memory backend.

`list_memories` defaults to 50 records and accepts `limit` (1–50) and a nonnegative
integer `offset` (default 0). Results put `total`, `returned`, `offset`, `limit`,
and `next_offset` before the memory bodies. Follow `next_offset` with the same
filters and limit; null means no further page. Earlier offsets revisit previous
pages. The summary reports the page count separately from the total matching
count, including for an empty or out-of-range page. Invalid pagination is rejected.

`remember_memory` accepts optional `dedup_filters` for durable memories. These
filters scope duplicate detection independently from the metadata that will be
stored with the memory. Use metadata field names with string values for exact
matches; `tags` may be a string array.

Time-based facts do not belong in memory tools. Reminders, dated logs,
birthdays, medication schedules, and date-range questions should use
`event_item_add`, `event_item_change`, `event_item_remove`, `event_item_show`,
and `event_query`.

`query_memory_ids` is the deterministic memory-index lookup tool. It queries the
Mem0 pgvector/Postgres store directly with parameterized JSONB filters and
returns only a raw JSON array of memory IDs. It does not return content, counts,
metadata, tags, or any wrapper text, because the result is meant to stay small
enough for follow-up recall steps.

Supported query knobs:

| Parameter     | Meaning                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| `text`        | Optional case-insensitive text match                                                 |
| `text_fields` | Top-level payload fields searched by `text`; defaults to `data` and `textLemmatized` |
| `tags_all`    | Every listed tag must be present                                                     |
| `tags_any`    | At least one listed tag must be present                                              |
| `tags_none`   | None of the listed tags may be present                                               |
| `where`       | Structured top-level payload filters                                                 |
| `date_field`  | Field used by `date_from` and `date_to`; defaults to `as_of`                         |
| `date_from`   | Inclusive lower bound for the date field                                             |
| `date_to`     | Inclusive upper bound for the date field                                             |
| `sort`        | Ordered list of payload fields and directions                                        |
| `limit`       | Optional maximum number of IDs; omit to return all matches                           |
| `offset`      | Optional number of matches to skip                                                   |

`where` filters support `eq`, `ne`, `contains`, `starts_with`, `ends_with`,
`gt`, `gte`, `lt`, `lte`, `exists`, `not_exists`, `in`, and `not_in`.

Example:

```json
{
  "tags_all": ["EXAMPLE.US"],
  "where": [{ "field": "kind", "op": "eq", "value": "research-summary" }],
  "sort": [
    { "field": "as_of", "direction": "desc" },
    { "field": "updatedAt", "direction": "desc" }
  ]
}
```

Example result:

```json
["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]
```

## URL reading and scratchpad

`read_url` calls the [Rust URL summarizer](../apps/url-summarizer/README.md)
configured by `urlSummarizerBaseUrl`. That app owns fetching, extraction,
summarization, and cache. Existing summaries are returned by default; pass
`include_content: true` for extracted Markdown as well. Without a summary,
extracted content is returned by default. PDF extraction uses Poppler, without OCR.

Scratchpad tools operate below `~/.clara/scratchpad/<user-id>/`, reject absolute
paths and traversal segments, and are for temporary conversational work.
The restored [task pipeline](playbooks.md) stores definitions and task artifacts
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
Host shell/file capabilities use the Clara service owner's OS authority.
`run_shell` has a 30-second default timeout; explicit `timeout` seconds are
floored/clamped to 0–3600, and 0 disables its timeout. Its stdout/stderr buffer
is bounded to 8 MiB. The working directory is explicit `cwd` or the process
default, not automatically the user's workspace preference. Nonzero exit status
is failure; use the exit/result fields rather than assuming captured text means success.

## Reusable playbook pipelines

`list_playbooks`, `run_playbook`, and `read_playbook_run` expose the original playbook runtime.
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
legacy prompt/MAGI task steps.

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
