# Tools

Tools are model-call capabilities. The app exposes built-in tools, MCP tools, and context-only tools.

Built-ins are grouped under `src/lib/server/tools/` and composed by `src/lib/server/tools/registry.ts`. MCP tools are discovered from configured MCP servers in `settings.mcpServers`. Context-only tools appear when the caller provides the matching `ToolContext` capability.

The registry does not own tool behavior. It imports focused groups such as `filesystem.ts`, `shell.ts`, `scratchpad.ts`, `content.ts`, `browser.ts`, `chat.ts`, `images.ts`, `research.ts`, `memory.ts`, and `notifications.ts`, then checks for duplicate tool names before exposing them.

## Built-In Tools

| Tool | Purpose |
|---|---|
| `read_file` | Read a UTF-8 file |
| `write_file` | Write or append a UTF-8 file |
| `list_directory` | List files and directories |
| `run_shell` | Run a shell command with a timeout |
| `read_url` | Read a URL through the global markdown cache |
| `remember_working_memory` | Store a short-term memory and optional reminder |
| `notify_user` | Send a Telegram notification |
| `search_previous_chats` | Semantic search over previous chats |
| `edit_image` | Run a Pillow edit script and attach the result |
| `attach_image` | Attach an image from a file path or data URL |

Path-like arguments support `@/` and `~/` after JSON parsing. See [Path Expansion](path-expansion.md).

### `read_url`

`read_url` is the URL-reading primitive for tasks and chats. It checks `~/.assistant/app.sqlite` before making a network request. On a cache miss it fetches the URL, extracts article-like markdown, and stores the content. If a summary exists, the tool returns the summary by default; pass `include_content: true` when the caller also needs the full extracted markdown. If no summary exists, the tool returns the extracted markdown content by default.

The cache is global to the device, not user-private. Entries are pruned when they are older than 90 days or have not been accessed for 30 days. The built-in tool and article-fetch script use the local extractive `ContentSummarizer`; lower-level callers can omit a summarizer and cache content with an empty summary. Summary generation has a 5 minute timeout. In-flight URL reads are marked in SQLite so concurrent callers do not fetch the same URL at the same time. The summarizer contract is model-agnostic: it can be backed by ONNX, llama.cpp, or another local runtime without changing the cache or tool contract.

### `remember_working_memory`

`remember_working_memory` stores a temporary fact through Mem0 and records its lifecycle in `app.sqlite`. It requires an `active_until` ISO timestamp so the memory has a deterministic end to its active life. Optional `event_at`, `reminder_at`, `reminder_message`, and `silent` fields create a Telegram notification action handled by the proactive heartbeat.

## Scratchpad Tools

Scratchpad tools provide profile-local durable files under:

```text
~/.assistant/users/<user-id>/scratchpad
```

Use `tasks/<task-id>/...` for task artifacts.

| Tool | Purpose |
|---|---|
| `scratchpad_read` | Read a UTF-8 scratchpad file |
| `scratchpad_write` | Write or append a UTF-8 scratchpad file |
| `scratchpad_list` | List scratchpad files |
| `scratchpad_json_read` | Read and parse JSON, returning `null` when missing |
| `scratchpad_json_write` | Atomically write pretty JSON |
| `scratchpad_queue_push` | Append items to a managed JSONL queue |
| `scratchpad_queue_claim` | Claim pending or expired queue entries |
| `scratchpad_queue_complete` | Mark claimed entries `done`, `failed`, or `pending` |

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

## Context Tools

These tools are injected only when the caller provides the matching context.

### `enqueue_task`

Available when `ToolContext.taskEnqueuer` is present. Queues a task through the device-wide scheduler without blocking the current run.

```json
{
  "task": "research-security",
  "inputs": { "symbol": "EXAMPLE.US" },
  "title": "Research EXAMPLE.US",
  "dedupe_key": "research-security:EXAMPLE.US",
  "priority": 0
}
```

### `spawn_agent`

Available when `ToolContext.agentRunner` is present. Runs a focused subagent call with either a named agent or a custom system prompt.

### `use_skill`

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
  taskEnqueuer?: (nameOrSlug: string, opts?: TaskEnqueueOpts) => Promise<string>
}
```

Chat always loads skills and an agent runner. Task prompt, MAGI, and condition steps receive skill context and can receive task enqueue and agent context. Shell steps do not call model tools directly.
