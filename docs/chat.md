# Chat System

The chat system provides session-based conversations with streaming LLM responses, automatic tool-call loops, and context compaction.

## Overview

The chat endpoint (`POST /api/chat`) accepts a list of multipart messages and an optional agent ID. It streams the LLM response back via a `ReadableStream`, handling tool calls automatically in a loop until the model produces a final response.

## Request

```json
{
  "messages": [
    {
      "role": "user",
      "content": {
        "version": 1,
        "parts": [
          { "type": "text", "text": "What is in this image?" },
          {
            "type": "image",
            "assetId": "asset-id",
            "mimeType": "image/jpeg",
            "filename": "photo.jpg",
            "url": "/api/assets/asset-id"
          }
        ]
      }
    }
  ],
  "agentId": "researcher"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `messages` | ChatMessage[] | Yes | Conversation history in the app's multipart message format |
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
```

### Tool Call Notification

```
[calling tools: read_file, read_url]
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

Messages use the app's multipart format:

```typescript
{
  role: "user" | "assistant",
  content: {
    version: 1,
    parts: Array<
      | { type: "text"; text: string }
      | { type: "image"; assetId: string; mimeType: string; filename: string; url?: string }
    >
  }
}
```

The chat endpoint converts this internal format into the provider's OpenAI-compatible message format at request time. Image parts are loaded from local asset storage and sent as `image_url` data URLs. The model also receives each attached image's local asset path so it can call `edit_image` for deterministic edits, or `attach_image` for images created by other tools.

Messages are stored in SQLite with:
- `id`: auto-incrementing integer
- `session_id`: UUID referencing the session
- `role`: `"user"` or `"assistant"`
- `content`: serialized multipart JSON; malformed stored rows are preserved as text-only messages
- `created_at`: unix timestamp (`Date.now()`)

Images and other binary assets are stored separately under `~/.assistant/assets` and tracked in the `assets` table.

Previous chat search is indexed separately in `message_embeddings`. This powers the `search_previous_chats` tool only; previous chats are not automatically injected into model context.

To backfill existing chats with CPU embeddings:

```bash
npm run chat:embed -- --all-users
```

The backfill script embeds both active and archived sessions. It truncates each message to 1200 characters for embedding so long transcripts do not exceed the local embedding server's batch limits. Deleted chats are not indexed.

## Memory Review

Chat messages can also be reviewed later for durable memory candidates. The review cursor is stored in `chat_memory_reviews`, per profile and per session, so each processed window is only reviewed once.

The `chat-memory-review` task is scheduled for every three hours but ships disabled by default. When enabled, it:

1. Runs the deterministic chat memory review collector for a small batch of old chat windows.
2. Extracts self-contained durable memory candidates from each window.
3. Stores each candidate through the `/api/memory/dedup-store` service.
4. Runs the deterministic chat memory review marker after the window is processed.

This keeps raw previous chat snippets out of automatic context while still giving the assistant a path to promote stable facts, preferences, and decisions into curated long-term memory.

## Memory Context Injection

Before each chat request, the server builds a compact semantic query from the recent user messages and asks the configured memory store for matching memories. Only records with a relevance score above the configured threshold are injected into the system prompt. Mem0 is behind the app's `MemoryStore` interface, with Postgres/pgvector configured as Mem0's vector store.

Defaults:

| Setting | Default | Description |
|---|---:|---|
| `memoryContext.enabled` | `true` | Set to `false` to disable automatic memory context |
| `memoryContext.limit` | `5` | Maximum memories to retrieve |
| `memoryContext.minScore` | `0.35` | Minimum memory relevance score for injection; relevance is backend-specific and may be above `1` |
| `memoryContext.maxChars` | `1600` | Maximum injected memory-context characters |
| `memoryContext.timeoutMs` | `1800` | Lookup timeout; chat continues without memory context on timeout/error |

This injection can include any semantically relevant memory. Previous chat snippets remain available through `search_previous_chats`, but they are not automatically inserted.

Short-term working memories inside the configured rolling time window are
injected separately as `# Working Memory`. Those records are created with the
`remember_working_memory` tool, indexed by `working_memories` in `app.sqlite`,
and removed from active working-memory context when their `active_until` time
passes. They can still appear in `# Relevant Memory` when semantic retrieval
finds them relevant to the current chat.

## Tool Call Annotations

Before sending message history to the LLM, tool-call annotations are stripped:

```
[calling tools: read_file, read_url]
```

These annotations are client-side UI artifacts and would confuse the LLM if included in the conversation history.

## Session Database

Sessions are stored in SQLite at `~/.assistant/users/<user-id>/.sessions.sqlite`:

```sql
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  agent_id   TEXT,
  archived_at INTEGER
);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE assets (
  id          TEXT PRIMARY KEY,
  storage_key TEXT NOT NULL,
  filename    TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  width       INTEGER,
  height      INTEGER,
  source      TEXT,
  created_at  INTEGER NOT NULL
);
```

The database uses WAL mode for concurrent read performance.

## API Endpoints

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/chat` | Send messages, receive streaming response |
| `POST` | `/api/assets` | Upload an image asset |
| `GET` | `/api/assets/<id>` | Serve image bytes or metadata with `?meta=1` |
