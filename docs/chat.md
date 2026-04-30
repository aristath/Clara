# Chat System

The chat system provides session-based conversations with streaming LLM responses, automatic tool-call loops, and context compaction.

## Overview

The chat endpoint (`POST /api/chat`) accepts a list of messages and an optional agent ID. It streams the LLM response back via a `ReadableStream`, handling tool calls automatically in a loop until the model produces a text-only response.

## Request

```json
{
  "messages": [
    { "role": "user", "content": "Hello, who are you?" },
    { "role": "assistant", "content": "I'm your assistant." }
  ],
  "agentId": "researcher"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `messages` | ChatCompletionMessage[] | Yes | Conversation history (OpenAI message format) |
| `agentId` | string | No | ID of the agent to use (sets system prompt and temperature) |

## Response

A `text/plain` stream with the following event formats:

### Text Content

```
Streaming text content is sent as-is.
```

### Reasoning Content

The chat endpoint receives `reasoning_content` as a separate delta field from the LLM. A `ThinkTagWrapper` state machine handles interleaving of reasoning and content chunks (reasoning-only, content-only, reasoning→content, content→reasoning, alternating) and wraps them in `<think>`…`</think>` tags.

```
<think>
The model's internal reasoning, wrapped in <think> tags.
</think>

### Tool Call Notification

```
[calling tools: read_file, fetch_url]
```

A leading newline precedes this marker. Sent between the text content and the tool call details.

### Tool Call

```
────────────────────────────────────────────────────────────
[TOOL CALL] read_file
{
  "path": "/some/file.txt"
}
────────────────────────────────────────────────────────────
```

### Tool Result

```
────────────────────────────────────────────────────────────
[TOOL RESULT] read_file
<file contents>
────────────────────────────────────────────────────────────
[RESPONSE 1]
```

The `[RESPONSE N]` header indicates this is the Nth LLM turn after tool execution.

### Context Compaction

```
__COMPACT__:base64-encoded-compacted-messages
```

Sent when context compaction is triggered. The payload is a base64-encoded JSON array of compacted messages that the client should use to replace the conversation history.

### Error

```

[error: <error message>]
```

## Streaming Loop

The chat endpoint runs an LLM call loop:

1. Send system prompt (date + workspace note + agent system prompt if selected) + conversation history to the LLM with `stream_options: { include_usage: true }`
2. Stream the response, accumulating text content and tool call deltas. Token usage is captured from the API response's `usage.total_tokens` field.
3. If the model emits tool calls:
   a. Notify the client (`[calling tools: ...]`)
   b. Build the assistant message with tool calls
   c. Execute each tool (builtin first, then MCP)
   d. Add tool results to the message history
   e. Loop back to step 1
4. If the model produces text only (no tool calls):
   a. Send the final content
   b. Check if context compaction is needed
   c. Exit the loop

## Tool Call Handling

### Native Tool Calls

The OpenAI SDK natively streams tool calls as deltas. Each delta contains partial function name and arguments. These are accumulated by index and assembled into complete tool calls.

### XML Tool Calls (Fallback)

Some local models emit tool calls in XML format instead of the OpenAI native format:

```xml
<tool_call>
<function=read_file>
{"path": "/some/file.txt"}
</tool_call>
</tool_call>
```

The chat endpoint checks for `<tool_call>` in the response text when no native tool calls were detected. If found, it attempts to extract XML-format tool calls using regex parsing.

### Tool Execution Order

1. Builtin tools are checked first (`callBuiltinTool`)
2. If no builtin matches, MCP tools are tried (`callMCPTool`)
3. If neither finds the tool, an error is returned to the LLM

### Tool Call Errors

If a tool call fails (JSON parse error, tool execution error), the error message is returned as the tool result and the LLM is given a chance to retry with corrected arguments.

## Context Compaction

When enabled (`contextSize > 0` in settings), the system monitors token usage and compacts the conversation when it reaches 80% of the configured limit.

### How It Works

1. After each LLM turn, the system checks `lastUsageTokens` (from the API response) or estimates tokens using a simple character-based heuristic (`chars / 3.5`)
2. If usage >= `contextSize * 0.8`, compaction is triggered
3. The conversation is summarized: all user/assistant turns are extracted, cleaned (reasoning tags removed), and fed to the LLM with a summarization prompt
4. The result is a two-message replacement:
   - System message: `[Previous conversation has been summarized to free up context.]`
   - Assistant message: `Summary of our conversation so far:\n<summary>`
5. The compacted messages are base64-encoded and sent to the client via the `__COMPACT__:` sentinel

### Token Estimation

When the API doesn't return token usage (or it's unavailable), a simple heuristic is used:

```
estimatedTokens = totalCharacters / 3.5
```

This is a rough approximation — actual token counts vary by model and content.

## Agent Integration

When an `agentId` is provided:

1. The agent is resolved (frontmatter + skills loaded)
2. The agent's system prompt is prepended to the date prefix
3. The agent's temperature is used for the LLM call
4. The agent's skills are made available as tools

If the agent is not found, a 400 error is returned.

## Message History Format

Messages follow the OpenAI Chat Completion format:

```typescript
{
  role: "user" | "assistant",
  content: string
}
```

Messages are stored in SQLite with:
- `id`: auto-incrementing integer
- `session_id`: UUID referencing the session
- `role`: `"user"` or `"assistant"`
- `content`: the message text (may include tool call annotations)
- `created_at`: unix timestamp (`Date.now()`)

## Tool Call Annotations

Before sending message history to the LLM, tool-call annotations are stripped:

```
[calling tools: read_file, fetch_url]
```

These annotations are client-side UI artifacts and would confuse the LLM if included in the conversation history.

## Session Database

Sessions are stored in SQLite at `~/.assistant/.sessions.sqlite`:

```sql
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  agent_id   TEXT
);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
```

The database uses WAL mode for concurrent read performance.

## API Endpoints

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/chat` | Send messages, receive streaming response |
