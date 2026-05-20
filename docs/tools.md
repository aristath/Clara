# Tools

Tools are model-call capabilities. The app exposes built-in tools, MCP tools, and context-only tools.

Built-ins are grouped under `src/lib/server/tools/` and composed by `src/lib/server/tools/registry.ts`. MCP tools are discovered from configured MCP servers in `settings.mcpServers`. Context-only tools appear when the caller provides the matching `ToolContext` capability.

The registry does not own tool behavior. It imports focused groups such as `filesystem.ts`, `shell.ts`, `scratchpad.ts`, `content.ts`, `browser.ts`, `chat.ts`, `images.ts`, `memory.ts`, and `notifications.ts`, then checks for duplicate tool names before exposing them.

## Built-In Tools

| Tool | Purpose |
|---|---|
| `read_file` | Read a UTF-8 file |
| `write_file` | Write or append a UTF-8 file |
| `list_directory` | List files and directories |
| `run_shell` | Run a shell command with a timeout |
| `read_url` | Read a URL through the global markdown cache |
| `remember_memory` | Store a memory; `event_at` records when it is about |
| `search_memories` | Search stored memories by meaning and optional filters |
| `list_memories` | List memories, optionally by event-time bounds |
| `query_memory_ids` | Query the memory database with deterministic filters and return only matching IDs |
| `update_memory` | Update memory content or event time |
| `delete_memory` | Delete a memory |
| `notify_user` | Send a Telegram notification |
| `search_previous_chats` | Semantic search over previous chats |
| `list_tasks` | List configured Clara tasks |
| `run_task` | Start a configured Clara task and return the durable run ID |
| `edit_image` | Run a Pillow edit script and attach the result |
| `attach_image` | Attach an image from a file path or data URL |
| `avatar_list_expressions` | List live Clara avatar expressions and usage notes |
| `avatar_set_expression` | Set the live Clara avatar expression |
| `display_surface` | Display HTML on Clara's physical display surface |

Path-like arguments support `@/` and `~/` after JSON parsing. See [Path Expansion](path-expansion.md).

## Memory Tools

`remember_memory`, `search_memories`, `list_memories`, `update_memory`, and
`delete_memory` operate through the configured memory backend.

`remember_memory` accepts optional `dedup_filters` for durable memories. These
filters scope duplicate detection independently from the metadata that will be
stored with the memory. Use metadata field names with string values for exact
matches; `tags` may be a string array.

`query_memory_ids` is the deterministic memory-index lookup tool. It queries the
Mem0 pgvector/Postgres store directly with parameterized JSONB filters and
returns only a raw JSON array of memory IDs. It does not return content, counts,
metadata, tags, or any wrapper text, because the result is meant to stay small
enough for follow-up recall steps.

Supported query knobs:

| Parameter | Meaning |
|---|---|
| `text` | Optional case-insensitive text match |
| `text_fields` | Top-level payload fields searched by `text`; defaults to `data` and `textLemmatized` |
| `tags_all` | Every listed tag must be present |
| `tags_any` | At least one listed tag must be present |
| `tags_none` | None of the listed tags may be present |
| `where` | Structured top-level payload filters |
| `date_field` | Field used by `date_from` and `date_to`; defaults to `as_of` |
| `date_from` | Inclusive lower bound for the date field |
| `date_to` | Inclusive upper bound for the date field |
| `sort` | Ordered list of payload fields and directions |
| `limit` | Optional maximum number of IDs; omit to return all matches |
| `offset` | Optional number of matches to skip |

`where` filters support `eq`, `ne`, `contains`, `starts_with`, `ends_with`,
`gt`, `gte`, `lt`, `lte`, `exists`, `not_exists`, `in`, and `not_in`.

Example:

```json
{
  "tags_all": ["CAT.3750.AS"],
  "where": [
    { "field": "kind", "op": "eq", "value": "research-summary" }
  ],
  "sort": [
    { "field": "as_of", "direction": "desc" },
    { "field": "updatedAt", "direction": "desc" }
  ]
}
```

Example result:

```json
["2abdcd7a-ef2e-483a-938d-5d3718332dfc","7dbdc4f0-0bdf-4a84-890c-c48d050bdeb4"]
```

### `read_url`

`read_url` is the URL-reading primitive for tasks and chats. It checks `~/.clara/app.sqlite` before making a network request. On a cache miss it fetches the URL, extracts article-like markdown, and stores the content. If a summary exists, the tool returns the summary by default; pass `include_content: true` when the caller also needs the full extracted markdown. If no summary exists, the tool returns the extracted markdown content by default.

Scratchpad files live under:

```text
~/.clara/users/<user-id>/scratchpad
```

Use `tasks/<task-id>/...` for task artifacts.

The scratchpad is a temporary workspace for drafts, intermediate artifacts, and
task work queues. It must not become a substitute store for memories, reminders,
scheduled tasks, identity, or settings.

| Tool | Purpose |
|---|---|
| `scratchpad_read` | Read a temporary workspace file |
| `scratchpad_write` | Write or append a temporary draft or artifact |
| `scratchpad_list` | List temporary workspace files |
| `scratchpad_json_read` | Read temporary structured JSON, returning `null` when missing |
| `scratchpad_json_write` | Atomically write temporary structured JSON |
| `scratchpad_queue_push` | Append items to a temporary managed JSONL work queue |
| `scratchpad_queue_claim` | Claim pending or expired temporary work queue entries |
| `scratchpad_queue_complete` | Mark claimed temporary work entries `done`, `failed`, or `pending` |

Managed queue operations use a hidden per-file lock beside the queue file, such as `.pending.jsonl.lock`. The lock is created with exclusive file creation and is treated as stale after 30 minutes based on file mtime.

## Browser Tools

Browser tools expose the profile-local persistent browser session owned by `src/lib/server/integrations/browser.ts`.

| Tool | Purpose |
|---|---|
| `browser_open` | Open an absolute URL |
| `browser_observe` | Return current page URL, title, visible text, and refs |
| `browser_click` | Click a visible element |
| `browser_type` | Type into an input-like element |
| `browser_press` | Press a key |
| `browser_upload_file` | Attach a local file to a file input |
| `browser_screenshot` | Capture and attach the current viewport |
| `browser_close` | Close the persistent browser session |

## Task Tools

`list_tasks` returns a compact list of configured task IDs, names, enabled
state, and descriptions. `run_task` starts one task asynchronously through the
same durable manual-run path used by the Tasks UI. It returns the run ID and
queued status; it does not wait for the task to finish.

Example:

```json
{
  "task_id": "rate-security",
  "inputs": {
    "symbol": "CAT.3750.AS"
  },
  "mode": "deep"
}
```

## Avatar Tools

Avatar tools talk to the local Clara Avatar Kiosk. The default base URL is
`http://127.0.0.1:2747`; set `CLARA_AVATAR_BASE_URL` to override it. If the
kiosk has a control token configured, set `CLARA_AVATAR_TOKEN`.

`avatar_list_expressions` calls `GET /expressions` and returns the live
expression names plus Clara-facing usage notes. `avatar_set_expression` calls
`POST /expression` with `{ expression, value }`, where `value` is either a
scalar from `0` to `1` or a two-number range `[min,max]`.

## Surface Tool

`display_surface` displays an HTML string on Clara's 400x600 vertical physical
display surface. The default renderer URL is `http://127.0.0.1:2749/display`;
set `CLARA_SURFACE_URL` to override it.

## Context Tools

These tools are injected only when the caller provides the matching context.

### `spawn_agent`

Available when `ToolContext.agentRunner` is present. Runs a focused subagent call with either a named agent or a custom system prompt.

### `load_skill`

Available when skills are loaded into the context. Returns the selected skill's instructions so the model can follow them.

## MCP Tools

MCP servers are configured in settings:

```json
{
  "mcpServers": [
    {
      "name": "searxng",
      "command": "npx",
      "args": ["-y", "mcp-searxng"],
      "env": { "SEARXNG_URL": "http://localhost:8888" }
    }
  ]
}
```

The MCP pool keeps connections alive for a stable configuration and reconnects when settings change. Tool resolution order is:

1. Built-in/context tools through `callBuiltinTool`
2. MCP tools through `callMCPTool`
3. Unknown tool error

## Tool Context

```ts
interface ToolContext {
  skills?: Skill[]
  agentRunner?: (prompt: string, opts?: AgentRunOpts) => Promise<string>
}
```

Chat always loads skills and an agent runner. Task prompt, MAGI, and condition steps receive skill context and agent context. Shell steps do not call model tools directly.
