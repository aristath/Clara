# Tools

Tools are capabilities the LLM can invoke during chat and workflow execution. There are three categories: **built-in tools**, **MCP tools**, and **context tools** (injected based on the execution context).

## Built-in Tools

These are always available when the LLM is called. They're defined in `src/lib/server/tools.ts`.

### `read_file`

Read the contents of a file. Supports `@/` (workspace) and `~/` (home) prefixes.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Absolute or relative path to the file |

**Returns:** File contents as a string.

### `write_file`

Write content to a file. Creates the file if it doesn't exist. Supports `@/` (workspace) and `~/` (home) prefixes.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Absolute or relative path to the file |
| `content` | string | Yes | Content to write |
| `append` | boolean | No | If true, append to the file instead of overwriting |

**Returns:** `OK — wrote N bytes to <path>`

### `list_directory`

List files and subdirectories at a path. Supports `@/` (workspace) and `~/` (home) prefixes.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Directory path to list |

**Returns:** Lines of `dir <name>` or `file <name>`.

### Scratchpad Tools

Scratchpad tools provide profile-local file persistence for chat and workflows under `~/.assistant/users/<user>/scratchpad`. Paths are always relative to that root; use `workflows/<workflow-id>/...` for workflow artifacts. Absolute paths and `..` segments are rejected.

Use these for resumable workflow pipelines: snapshots, markdown artifacts, JSONL logs, and managed queues.

#### `scratchpad_read`

Read a UTF-8 scratchpad file.

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Relative scratchpad file path |
| `max_bytes` | number | No | Maximum bytes to return; defaults to 200,000 |

#### `scratchpad_write`

Write a UTF-8 scratchpad file. Overwrite mode is atomic; append mode is useful for Markdown logs and JSONL files.

Do not use `scratchpad_write` to modify managed queue files. Queue files should only be changed through `scratchpad_queue_push`, `scratchpad_queue_claim`, and `scratchpad_queue_complete`, because those tools take the queue lock and preserve claim metadata.

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Relative scratchpad file path |
| `content` | string | Yes | Content to write |
| `mode` | `"overwrite"` \| `"append"` | No | Defaults to `"overwrite"` |

#### `scratchpad_list`

List scratchpad files and directories.

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | No | Relative directory path; defaults to root |
| `recursive` | boolean | No | Whether to recurse |
| `limit` | number | No | Maximum entries; defaults to 200 |

#### `scratchpad_json_read` / `scratchpad_json_write`

Read or atomically write JSON snapshots. `scratchpad_json_read` returns `null` if the file does not exist.

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Relative JSON file path |
| `value` | JSON | Yes for write | JSON value to write |

#### `scratchpad_queue_push`

Append items to a managed JSONL queue. Each line is a queue entry with metadata: `id`, `status`, `item`, `attempts`, timestamps, and claim fields.

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Relative queue file path, usually `.jsonl` |
| `items` | array | Yes | Items to enqueue |
| `dedupe_key` | string | No | Dot path on each item, such as `url`, used to skip existing items |

#### `scratchpad_queue_claim`

Claim pending or expired queue items. Claimed entries receive a `claim_id` and `lease_until`; complete them with `scratchpad_queue_complete`.

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Relative queue file path |
| `limit` | number | No | Maximum items to claim; defaults to 10, capped at 100 |
| `lease_seconds` | number | No | Lease duration; defaults to 3600, capped at 86400 |

#### `scratchpad_queue_complete`

Mark claimed queue items as `done`, `failed`, or `pending` (release back to queue).

| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | Yes | Relative queue file path |
| `claims` | array | Yes | Objects with `id` and optional `claim_id` from `scratchpad_queue_claim` |
| `status` | `"done"` \| `"failed"` \| `"pending"` | Yes | New queue status |
| `result` | JSON | No | Optional result payload |
| `error` | string | No | Optional error text for failed items |

Claimed entries require the current `claim_id` returned by `scratchpad_queue_claim`; stale or missing claim IDs are rejected.

Managed queue operations use a hidden per-file lock beside the queue file, such as `.pending.jsonl.lock`. The lock is created with exclusive file creation, waited on for up to 5 seconds during normal contention, and treated as stale after 30 minutes based on file mtime.

### `run_shell`

Run a shell command and return its stdout and stderr. The `command` and `cwd` arguments support `@/` (workspace) and `~/` (home) prefixes, which are expanded before execution.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `command` | string | Yes | Shell command to execute |
| `cwd` | string | No | Working directory |
| `timeout` | number | No | Timeout in seconds (default: 30) |

**Returns:** stdout (trimmed), optionally followed by `[stderr]\n<stderr>`. Returns `"(no output)"` if both are empty.

**Note:** Default timeout is 30 seconds. The builtin tool uses the default `maxBuffer` (1MB). The workflow `shell` step uses `maxBuffer: 8MB` (configured in `shell.ts`).

### `enqueue_workflow`

Queue a workflow to run later through the device-wide scheduler. This is intended for producer workflows that fan out independent worker jobs without holding the current workflow open until each worker finishes.

**Available when:** `ToolContext.workflowEnqueuer` is provided, currently workflow prompt/magi/condition steps.

| Field | Type | Required | Description |
|---|---|---|---|
| `workflow` | string | Yes | Workflow name or slug to queue |
| `inputs` | Record<string, string> | No | Inputs injected as initial outputs; queued workflow can reference them as `{{key.output}}` |
| `title` | string | No | Human-readable queue title |
| `dedupe_key` | string | No | Skip enqueue if a queued/claimed/running work item already has this key |
| `priority` | number | No | Higher priority runs first |

**Returns:** JSON containing the queued work item id, status, workflow id, task id, title, and dedupe key.

### `fetch_url`

Fetch a URL and return its content as plain text. HTML tags are stripped. Paths in arguments support `@/` (workspace, defaults to `~/.assistant`) and `~/` (home directory) prefixes, which are expanded before execution.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `url` | string | Yes | The URL to fetch |

**Returns:** Cleaned text content (up to 50,000 characters). Longer content is truncated with a notice.

**User-Agent:** `Mozilla/5.0 (compatible; assistant-bot/1.0)`

**Caching:** This is the only built-in tool that's cached within a single LLM session (deduplicated tool calls return `[deduplicated]` prefix).

**Error handling:** If the HTTP response is not OK, the tool throws `Error: Request failed with <status> <statusText>`.

### `notify_user`

Send a short Telegram notification to the configured user. This is intended for completion notices, blockers, or important updates when the user is away from the browser.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `message` | string | Yes | Notification text |
| `silent` | boolean | No | Send without a phone notification sound |

**Returns:** Whether the message was sent or skipped because Telegram is not configured.

### `search_previous_chats`

Search the active profile's previous chat history by semantic similarity. Results are prior conversation snippets, not curated long-term memories.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `query` | string | Yes | Search query for prior chats |
| `limit` | number | No | Maximum snippets to return; defaults to 5 |

**Returns:** Compact snippets with session name, timestamp, and similarity score.

### `list_chat_memory_review_candidates`

Return profile-local chat windows that have not yet been reviewed for durable memory candidates. This is intended for scheduled memory-maintenance workflows, not normal chat context injection.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `limit` | number | No | Maximum review windows to return; defaults to 4 |
| `window_messages` | number | No | Maximum messages per window; defaults to 16 |
| `older_than_minutes` | number | No | Only include messages older than this many minutes; defaults to 45 |

**Returns:** A JSON array of review windows containing `session_id`, `session_name`, `from_message_id`, `through_message_id`, `message_count`, and `transcript`.

### `mark_chat_memory_reviewed`

Advance a session's memory-review cursor after a review window has been processed.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `session_id` | string | Yes | Session id from a review candidate |
| `through_message_id` | number | Yes | Highest processed message id |

**Returns:** A short confirmation string.

### `edit_image`

Edit an uploaded or local image by running a Pillow Python snippet and attaching the output image back to the chat. Use this for deterministic image operations such as cropping, resizing, recoloring, compositing, annotation, cleanup, filters, and format conversion.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `input_path` | string | Yes | Local path to the source image. Uploaded chat images expose this as `local_path` in the model context |
| `python` | string | Yes | Python code run with `input_path`, `output_path`, `image`, and common Pillow modules predefined |
| `filename` | string | No | Filename for the edited output |
| `alt` | string | No | Alt text or caption for the chat image |

**Returns:** Markdown for displaying the edited image, plus asset metadata. Requires Python with Pillow available on the host.

### `attach_image`

Attach an image from a local path or data URL so it can be displayed in the chat response. Use this for images created by other tools or scripts.

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `path` | string | No | Local image path |
| `data_url` | string | No | Base64 image data URL |
| `filename` | string | No | Display filename |
| `alt` | string | No | Alt text or caption |

**Returns:** Markdown for displaying the attached image and the stored asset ID.

## Context Tools

These tools are injected dynamically based on the execution context. They're only available when the appropriate context is provided.

### `run_workflow`

Run a named workflow as a sub-task and return its final output.

**Available when:** `ToolContext.workflowRunner` is provided (in workflow steps and chat).

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `workflow` | string | Yes | Name or slug of the workflow to run |
| `inputs` | Record\<string, string\> | No | Key-value pairs injected as initial outputs. The workflow can reference them as `{{key.output}}` |

**Returns:** The final output of the sub-workflow.

**Error:** Returns `"run_workflow is not available in this context."` if not available.

### `spawn_agent`

Spawn an independent subagent with its own context window to handle a focused task. The subagent runs in isolation and shares no history with the current conversation.

**Available when:** `ToolContext.agentRunner` is provided (in workflow steps and chat).

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | Yes | The task for the subagent. Be self-contained — include all context it needs |
| `agent` | string | No | Name of a configured agent (provides its system prompt and temperature). Ignored if `system_prompt` is provided |
| `system_prompt` | string | No | Custom system prompt for the subagent. Ignored when `agent` is specified |

**Returns:** The subagent's final output. Workflow subagents can use tools; chat subagents run as focused single-shot agent calls without their own tool loop.

**MAGI:** Chat can consult MAGI by loading the `consult-magi` skill and calling `spawn_agent` with `agent: "magi"`.

### `use_skill`

Load a skill to gain specialized capabilities for the current task.

**Available when:** Skills are loaded in the context (chat always has skills; workflows may not).

**Arguments:**
| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | Yes | Name of the skill to load |

**Returns:** The skill's content formatted as:
```
# Skill: <name>

<skill content>
```

## MCP Tools

MCP (Model Context Protocol) servers provide additional tools dynamically. When an MCP server connects, its tools are discovered and converted to OpenAI function definitions.

### How MCP Tools Work

1. MCP servers are configured in `settings.json` under `mcpServers`
2. On startup, each server is spawned as a child process with stdio transport
3. The server's tools are discovered via `listTools()`
4. Tools are converted to OpenAI function definitions and injected into the LLM call
5. When the LLM calls an MCP tool, the request is forwarded to the appropriate server

### MCP Pool

MCP connections are pooled at the process level to avoid the overhead of spawning new processes on every request:

- Connections are keyed by the JSON-serialized MCP server configuration
- When configuration changes, old connections are torn down and new ones are spawned
- Connections are cleaned up on process exit (`SIGINT`, `SIGTERM`, `beforeExit`)

### Tool Resolution Order

When the LLM calls a tool:
1. Builtin tools are checked first (`callBuiltinTool`)
2. If no builtin matches, MCP tools are tried (`callMCPTool`)
3. If neither finds the tool, an error is returned

### MCP Tool Errors

If an MCP tool call fails (server error, timeout, etc.), the error message is returned as the tool result. The LLM can then decide whether to retry with different arguments.

## Tool Caching

Within a single LLM session (the tool-call loop), some tool results are cached to avoid redundant calls:

| Tool | Cached? | Reason |
|---|---|---|
| `fetch_url` | Yes | Pure function of URL + network state during the call |
| All others | No | `read_file` returns stale content after writes, `run_shell` has side effects, MCP calls have opaque semantics |

Cacheable tools that are called with identical arguments return `[deduplicated]\n<cached result>` instead of re-executing.

## Tool Context

The `ToolContext` interface carries contextual information for tool injection:

```typescript
interface ToolContext {
  skills?: Skill[]
  agentRunner?: (prompt: string, opts?: AgentRunOpts) => Promise<string>
  workflowRunner?: (nameOrSlug: string, inputs?: Record<string, string>) => Promise<string>
}
```

- `skills` — Makes `use_skill` available
- `agentRunner` — Makes `spawn_agent` available
- `workflowRunner` — Makes `run_workflow` available

These are injected at different levels:
- **Chat:** Always has `skills`; may have `agentRunner` and `workflowRunner` depending on context
- **Workflow steps:** Always has `agentRunner` and `workflowRunner` (for sub-workflow and sub-agent calls)
- **Scheduled workflows:** May or may not have skills depending on configuration

## Tool Definitions

All tools are defined as OpenAI function schemas:

```typescript
{
  type: "function",
  function: {
    name: string,
    description: string,
    parameters: {
      type: "object",
      properties: { ... },
      required: string[]
    }
  }
}
```

The OpenAI SDK uses these definitions to generate structured tool call requests.
