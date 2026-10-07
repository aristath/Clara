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

| Field      | Type          | Required | Description                                                 |
| ---------- | ------------- | -------- | ----------------------------------------------------------- |
| `messages` | ChatMessage[] | Yes      | Conversation history in the app's multipart message format  |
| `agentId`  | string        | No       | ID of the agent to use (sets system prompt and temperature) |

## Response

A `text/plain` stream with the following event formats:

### Text Content

```
Streaming text content is sent as-is.
```

### Reasoning Content

The chat endpoint receives reasoning as separate provider delta fields such as `reasoning_content` or `thinking`. A `ThinkTagWrapper` state machine handles interleaving of reasoning and content chunks (reasoning-only, content-only, reasoning→content, content→reasoning, alternating) and wraps them in `<think>`…`</think>` tags.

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

```json
{ "type": "compaction_committed", "payload": "base64-encoded-compacted-messages" }
```

Sent as a chat stream event after context compaction is committed by Core. For persistent sessions, the server has already atomically replaced the conversation history; clients refresh their session state and must not write the payload back. The distinct event name is intentional: clients from the earlier client-owned protocol ignore it instead of overwriting the newer server transcript. Updated clients also accept the old `compact` event when connected to an older Core.

### Error

```json
{ "type": "error", "error": "<error message>" }
```

### Loop Retry

If the loop guard detects repeated LLM output, the current provider request is aborted, any open `<think>` block is closed, and a visible retry marker is appended before Clara retries with a corrective prompt.

```
[loop detected; retrying response]
```

The stream is append-only. Already streamed text is not rewound or removed.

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
4. Before every model request, including tool continuations, Core checks whether the prompt has entered the configured reserve and compacts first when needed
5. If the model produces text only (no tool calls):
   a. Send the final content
   b. Perform a post-response compaction check using provider usage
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

Automatic compaction is server-owned and enabled by default. Core uses the router-reported model context window, capped by `contextSize` when that setting is greater than zero. A `contextSize` of zero means "use the model limit," not "disable compaction." A non-zero value is an explicit, trusted capacity override for providers that do not expose router metadata. Core caches successful discovery for at most 60 seconds and invalidates the cache immediately when an authoritative response no longer contains the model. If neither current/recent metadata nor a trusted override is available, chat fails closed with a configuration error. The dedicated `contextCompaction.enabled` setting controls whether automatic summarization runs; the context safety guard remains active when summarization is disabled.

The default policy reserves 25% of the effective window, keeps up to 16,000 tokens of recent user/assistant text outside the summary, and limits the generated summary to 8,000 tokens. The latest user turn and everything after it always remain verbatim, even when the configured recent-token value is zero. Compaction is refused when there is no older completed turn to summarize. All three values are configurable in web and Android settings.

### How It Works

1. Before every LLM request, Core estimates the complete prompt, including message framing, non-ASCII text, multimodal inputs, tool definitions, tool calls, arguments, and tool results
2. Core compacts when the estimate reaches `effectiveContextWindow * (1 - reservePercent / 100)`
3. A post-response check uses the provider's exact `total_tokens` when available and falls back to the complete request estimate
4. Older conversation is summarized under a dedicated system-level trust boundary. The transcript is JSON encoded and delimiter characters are escaped; reasoning tags are removed, while exact tool arguments and results remain in the summary input
5. For persistent active sessions, Core atomically replaces the stored history and creates the new assistant stream row in the same SQLite transaction. The replacement contains:
   - User message: `[Previous conversation has been summarized to free up context.]`
   - Assistant message: `Summary of our conversation so far:\n<summary>`
   - The configured recent canonical message tail, including structured attachments, external context, and tool parts
6. For preflight compaction during an active run, Core creates a fresh assistant row and emits a stream re-anchor event
7. After the server commit succeeds, the compacted messages are sent as a `compaction_committed` stream event so clients can refresh their view

The summary request has its own bounded output budget and a safety margin of the greater of 2,048 tokens or 5% of the model window. It is rejected before dispatch if its estimated prompt cannot fit safely. An empty model summary is also rejected. The original history remains intact and no `compaction_committed` event is emitted when either check fails.

The external-data authority boundary is part of every chat system prompt. This keeps compacted phone/application context untrusted even after its structured provenance has been summarized into text.

### Token Estimation

The OpenAI-compatible API and current router do not expose an authoritative preflight tokenizer. Until one is available, Core keeps two estimates: a calibrated planning estimate for compaction decisions and a stricter safety estimate for dispatch/output limits.

```
planningTokens = calibrated UTF8 text ratio + protocol overhead + multimodal allowances
safetyTokens   = stricter UTF8 text ratio + larger multimodal allowances
```

ASCII prose uses four bytes per planning token. The dispatch estimate uses three bytes for ordinary short ASCII words, but charges one token per byte for identifiers, numbers, long unbroken spans, symbol-heavy text, and non-ASCII byte-fallback input. Structured JSON receives an additional multiplier, message/tool framing receives enlarged protocol allowances, and media receives substantially larger fixed allowances. Automatic compaction runs when either the planning threshold or the conservative dispatch boundary is reached. Actual provider usage remains authoritative after a request and is discarded whenever compaction replaces the request history.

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
    version: 1 | 2 | 3,
    parts: Array<
      | { type: "text"; text: string }
      | { type: "image"; assetId: string; mimeType: string; filename: string; url?: string }
      | {
          type: "external_context"
          source: string
          label: string
          uri?: string
          mimeType?: string
          sizeBytes?: number
          text: string
          capturedAt: number
          untrusted: true
        }
    >
  }
}
```

The chat endpoint converts this internal format into the provider's OpenAI-compatible message format at request time. Still-image parts are loaded from local asset storage and sent as `image_url` data URLs. Video and GIF attachments are streamed from Clara's local workspace to a compatible inference server and sent as native `video_url` parts. Other files remain available at their explicit `@/` path so Clara can inspect them with its file and content tools. The model also receives each attached still image's local asset path so it can call `edit_image` for semantic reference-image edits, `generate_image` for new images, or `attach_image` for images created by other tools.

Messages are stored in SQLite with:

- `id`: auto-incrementing integer
- `session_id`: UUID referencing the session
- `role`: `"user"` or `"assistant"`
- `content`: serialized multipart JSON; malformed stored rows are preserved as text-only messages
- `created_at`: Unix epoch milliseconds (`Date.now()`)

Images and other binary assets are stored separately under `~/.clara/assets` and tracked in the `assets` table.

Sessions are stored in SQLite at `~/.clara/users/<user-id>/.sessions.sqlite`:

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

| Method | Path                    | Description                                            |
| ------ | ----------------------- | ------------------------------------------------------ |
| `POST` | `/api/chat`             | Send messages, receive streaming response              |
| `POST` | `/api/chat/attachments` | Upload an image, video, audio, document, or other file |
| `POST` | `/api/assets`           | Upload an image asset                                  |
| `GET`  | `/api/assets/<id>`      | Serve image bytes or metadata with `?meta=1`           |

# Context overflow recovery

Automatic semantic compaction remains the normal way to keep active context within the model's window. If compaction fails, cannot commit, or leaves a candidate that is still too large, the current run uses an emergency request projection instead of blocking the conversation. Recovery preserves system instructions, the latest user request, and delivered steering messages, then retains as many recent complete turns as fit. Native tool calls and their results stay together. Oversized completed tool rounds can be represented by a shortened result and a history reference without re-executing the tool.

This fallback never deletes or replaces stored messages and does not commit a shortened transcript as a semantic summary. The next user run attempts semantic compaction again, and background compaction remains enabled. Web clients display a non-blocking notice when recovery omits or shortens context; stream clients that do not support notices can safely ignore the new event.

Compaction attempts, failures, commits, and fallback metadata are recorded in the user's private `context-recovery.jsonl` file (1 MiB plus one rotated file). Conversation bodies and media are not logged. Cancellation still stops the run. System instructions, tool definitions, and a latest request that cannot fit even without any history remain a distinct input-capacity problem; recovery does not silently discard the latest request.
