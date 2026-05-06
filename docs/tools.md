# Tools

Tools are model-call capabilities. The app exposes built-in tools, MCP tools, and context-only tools.

Built-ins are registered in `src/lib/server/tools.ts`. MCP tools are discovered from configured MCP servers in `settings.mcpServers`. Context-only tools appear when the caller provides the matching `ToolContext` capability.

## Built-In Tools

| Tool | Purpose |
|---|---|
| `read_file` | Read a UTF-8 file |
| `write_file` | Write or append a UTF-8 file |
| `list_directory` | List files and directories |
| `run_shell` | Run a shell command with a timeout |
| `fetch_url` | Low-level uncached URL fetch that returns cleaned text |
| `read_url` | Read a URL through the global markdown+summary cache |
| `notify_user` | Send a Telegram notification |
| `search_previous_chats` | Semantic search over previous chats |
| `list_chat_memory_review_candidates` | Return bounded windows for memory review |
| `mark_chat_memory_reviewed` | Advance a memory-review cursor |
| `edit_image` | Run a Pillow edit script and attach the result |
| `attach_image` | Attach an image from a file path or data URL |

Path-like arguments support `@/` and `~/` after JSON parsing. See [Path Expansion](path-expansion.md).

### `read_url`

`read_url` is the preferred URL-reading primitive for reusable workflows and chats. It checks `~/.assistant/app.sqlite` before making a network request. On a cache miss it fetches the URL, extracts article-like markdown, generates a markdown summary, stores both, and returns the summary. Pass `include_content: true` when the caller needs the full extracted markdown.

The cache is global to the device, not user-private. Entries are pruned when they are older than 90 days or have not been accessed for 30 days. Summary generation has a 5 minute timeout, and in-flight URL reads are marked in SQLite so concurrent callers do not fetch and summarize the same URL at the same time.

## Scratchpad Tools

Scratchpad tools provide profile-local durable files under:

```text
~/.assistant/users/<user-id>/scratchpad
```

Use `pipelines/<pipeline-id>/...` for pipeline artifacts.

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

## Context Tools

These tools are injected only when the caller provides the matching context.

### `run_pipeline`

Available when `ToolContext.pipelineRunner` is present. Runs a named pipeline as a sub-task and returns its final output.

```json
{
  "pipeline": "memory-dedup-store",
  "inputs": {
    "memory": "The user prefers Qwen3-ASR for speech recognition."
  }
}
```

### `enqueue_pipeline`

Available when `ToolContext.pipelineEnqueuer` is present. Queues a pipeline through the device-wide scheduler without blocking the current run.

```json
{
  "pipeline": "research-security",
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
  pipelineRunner?: (nameOrSlug: string, inputs?: Record<string, string>) => Promise<string>
  pipelineEnqueuer?: (nameOrSlug: string, opts?: PipelineEnqueueOpts) => Promise<string>
}
```

Chat always loads skills and an agent runner. Pipeline prompt, MAGI, and condition steps can receive pipeline and agent context. Shell steps do not call model tools directly.
