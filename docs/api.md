# API Reference

All API endpoints are under `/api/`. The app uses SvelteKit's file-based routing.

## Chat

### `POST /api/chat`

Send messages and receive a streaming response.

**Request Body:**
```json
{
  "messages": [
    {
      "role": "user",
      "content": {
        "version": 1,
        "parts": [{ "type": "text", "text": "Hello" }]
      }
    }
  ],
  "agentId": "researcher"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `messages` | ChatMessage[] | Yes | Conversation history in multipart message format |
| `agentId` | string | No | Agent ID to use for system prompt and temperature |

**Response:** `text/plain` stream (SSE-like format, not actual SSE).

**Stream Events:**

| Format | Description |
|---|---|
| Raw text | LLM text content |
| `<think>...</think>` | Reasoning content |
| `[calling tools: <names>]` | Tool call notification |
| `[TOOL CALL] <name>\n<args>` | Tool call details |
| `[TOOL RESULT] <name>\n<result>` | Tool result |
| `[RESPONSE N]` | LLM turn indicator after tool execution |
| `__COMPACT__:base64...` | Context compaction signal |
| `[error: <message>]` | Error message |

**Error Responses:**

| Status | Description |
|---|---|
| 400 | No model selected or agent not found |

---

## Sessions

### `GET /api/sessions`

List active sessions by default. Use `?archived=1` to list archived sessions instead.

**Response:** `200 OK`
```json
[
  {
    "id": "uuid",
    "name": "Chat about X",
    "created_at": 1714464000000,
    "updated_at": 1714464100000,
    "agent_id": "researcher",
    "archived_at": null,
    "latest_message": "Last message content..."
  }
]
```

### `POST /api/sessions`

Create a new session.

**Request Body:**
```json
{
  "name": "New chat"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | No | Session name (defaults to "New chat" if empty) |

**Response:** `201 Created`
```json
{
  "id": "uuid",
  "name": "New chat",
  "created_at": 1714464000000,
  "updated_at": 1714464000000,
  "agent_id": null,
  "archived_at": null
}
```

### `GET /api/sessions/<id>`

Get a single session.

**Response:** `200 OK`
```json
{
  "id": "uuid",
  "name": "Chat about X",
  "created_at": 1714464000000,
  "updated_at": 1714464100000,
  "agent_id": "researcher",
  "archived_at": null
}
```

### `PUT /api/sessions/<id>`

Update a session (rename or change agent).

**Request Body:**
```json
{
  "name": "Renamed chat",
  "agent_id": "researcher",
  "archived": false
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | No | New session name |
| `agent_id` | string \| null | No | New agent ID (or null to clear) |
| `archived` | boolean | No | Archive (`true`) or unarchive (`false`) the session |

### `GET /api/sessions/<id>/messages`

Get all messages for a session.

**Response:** `200 OK`
```json
[
  {
    "id": 1,
    "session_id": "uuid",
    "role": "user",
    "content": {
      "version": 1,
      "parts": [{ "type": "text", "text": "Hello" }]
    },
    "created_at": 1714464000000
  }
]
```

### `POST /api/sessions/<id>/messages`

Append a message to a session.

**Request Body:**
```json
{
  "role": "user",
  "content": {
    "version": 1,
    "parts": [{ "type": "text", "text": "Hello" }]
  }
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `role` | `"user"` \| `"assistant"` | Yes | Message role |
| `content` | MessageContent \| string | Yes | Multipart message content. Plain strings are accepted for compatibility. |

**Response:** `201 Created`
```json
{
  "id": 1,
  "created_at": 1714464000000
}
```

### `PUT /api/sessions/<id>/messages`

Replace all messages for a session (used after context compaction).

**Request Body:**
```json
{
  "messages": [
    { "role": "user", "content": "[Previous conversation summarized]" },
    { "role": "assistant", "content": "Summary: ..." }
  ]
}
```

**Response:** `200 OK`
```json
{ "ok": true }
```

## Assets

### `POST /api/assets`

Upload an image asset for use in chat messages.

**Request Body:** `multipart/form-data` with a `file` field.

**Response:** `201 Created`
```json
{
  "id": "asset-id",
  "filename": "photo.jpg",
  "mimeType": "image/jpeg",
  "sizeBytes": 12345,
  "url": "/api/assets/asset-id",
  "width": 1280,
  "height": 720,
  "source": "upload"
}
```

### `GET /api/assets/<id>`

Streams the image bytes for display in the chat UI. Add `?meta=1` to receive the asset metadata JSON instead.

### `DELETE /api/sessions/<id>`

Delete a session and all its messages.

**Response:** `204 No Content`

---

## Workflows

### `GET /api/workflows`

List all workflows.

**Response:** `200 OK`
```json
[
  {
    "id": "my-workflow",
    "name": "My Workflow",
    "schedule": null,
    "enabled": false,
    "steps": []
  }
]
```

### `POST /api/workflows`

Create a new workflow.

**Request Body:**
```json
{
  "name": "New Workflow"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | No | Workflow name (defaults to "Untitled workflow") |

**Response:** `201 Created`
```json
{
  "id": "new-workflow",
  "name": "New Workflow",
  "schedule": null,
  "enabled": false,
  "steps": []
}
```

### `GET /api/workflows/<id>`

Get a single workflow by ID.

**Response:** `200 OK` — the workflow object, or `404 Not Found` if not found.

### `PUT /api/workflows/<id>`

Update a workflow.

**Request Body:** Partial or full workflow fields to merge with the existing workflow.

**Response:** `200 OK` — the updated workflow.

### `DELETE /api/workflows/<id>`

Delete a workflow.

**Response:** `204 No Content`

### `POST /api/workflows/<id>/run`

Execute a workflow immediately (not via schedule). Returns an SSE stream of execution events.

**Response:** `text/event-stream`

**SSE Events:**
```
data: {"type":"node:start","id":"research","label":"Research"}

data: {"type":"node:token","id":"research","text":"Researching..."}

data: {"type":"node:complete","id":"research","label":"Research","output":"Results..."}

data: {"type":"node:skip","id":"some-step","label":"Skipped Step"}

data: {"type":"node:error","id":"failed-step","label":"Failed","error":"Step failed: ..."}

data: {"type":"magi:output","id":"analysis","label":"Analysis","output":"Deep analysis results..."}

data: {"type":"done"}
```

**ExecutionEvent types:** `node:start`, `node:token`, `node:complete`, `node:skip`, `node:error`, `magi:output`, `done`.

**Note:** `node:token` events are emitted during execution but are NOT stored in the run registry (to save memory). The GET reconnection endpoint replays only non-token events.

**Error Response:**
```
data: {"type":"error","error":"Step failed: ..."}
```

**Concurrency:** Returns `409 Conflict` if a run is already in progress for this workflow.

### `GET /api/workflows/<id>/run`

Reconnect to an active or recently completed run and replay all events seen so far, then stream remaining events live.

**Response:** `text/event-stream` — same event format as POST.

### `DELETE /api/workflows/<id>/run`

Abort an active run.

**Response:** `204 No Content`

### `GET /api/scheduler`

Return a read-only snapshot of scheduler state from `~/.assistant/app.sqlite` plus in-process runtime activity.

**Response:** `200 OK`
```json
{
  "now": 1714464000000,
  "runtime": {
    "idle": true,
    "active": []
  },
  "summary": {
    "tasks": 2,
    "enabledTasks": 2,
    "queuedWork": 0,
    "runningWork": 0,
    "activeWork": 0,
    "disabledTasks": 0
  },
  "tasks": [],
  "queue": [
    {
      "id": "uuid",
      "workflowId": "securities-query-generate-one",
      "title": "Generate queries for EXAMPLE.US",
      "inputs": { "symbol": "EXAMPLE.US" },
      "dedupeKey": "securities-query-generate-one:EXAMPLE.US",
      "status": "queued"
    }
  ]
}
```

### `POST /api/scheduler`

Deterministically enqueue one or more workflow runs through the device-wide scheduler. This is useful from shell steps or scripts that should fan out worker workflows without asking an LLM to perform the enqueue calls.

**Single Request Body:**
```json
{
  "workflow": "securities-research-query-one",
  "inputs": {
    "symbol": "EXAMPLE.US",
    "name": "Example Company",
    "angle": "strategy",
    "query": "Example Company long term strategy moat R&D pipeline"
  },
  "title": "Research EXAMPLE.US strategy",
  "dedupe_key": "securities-research-query-one:EXAMPLE.US:strategy",
  "priority": 0
}
```

**Batch Request Body:**
```json
{
  "items": [
    { "workflow": "worker", "inputs": { "symbol": "EXAMPLE.US" }, "dedupe_key": "worker:EXAMPLE.US" },
    { "workflow": "worker", "inputs": { "symbol": "SAMPLE.EU" }, "dedupe_key": "worker:SAMPLE.EU" }
  ]
}
```

`dedupe_key` may also be sent as `dedupeKey`; `eligible_at` may also be sent as `eligibleAt`. `inputs` values are stored as strings.

**Response:** `201 Created`
```json
{
  "ok": true,
  "item": {
    "id": "uuid",
    "workflowId": "securities-research-query-one",
    "status": "queued",
    "inputs": { "symbol": "EXAMPLE.US" },
    "dedupeKey": "securities-research-query-one:EXAMPLE.US:strategy"
  }
}
```

---

## Agents

### `GET /api/agents`

List all agents.

**Response:** `200 OK`
```json
[
  {
    "id": "researcher",
    "name": "Researcher",
    "description": "Specialized in research",
    "temperature": 0.7,
    "skills": ["graphify"]
  }
]
```

---

## Settings

### `GET /api/settings`

Get current settings.

**Response:** `200 OK`
```json
{
  "llmBaseUrl": "http://localhost:8080/v1",
  "llmApiKey": "local",
  "defaultModel": "qwen36-35b-a3b-q8",
  "mcpServers": [...],
  "contextSize": 0,
  "postRunHook": { "workflowId": "post-run-retrospective" }
}
```

### `POST /api/settings`

Save settings. The payload is validated before saving.

**Request Body:** The full settings object (same schema as GET response).

**Response:** `200 OK`
```json
{ "ok": true }
```

---

## Skills

### `GET /api/skills`

List all skills.

**Response:** `200 OK`
```json
[
  {
    "name": "graphify",
    "description": "Convert input to knowledge graph",
    "content": "# graphify\n\n..."
  }
]
```

---

## Health

### `GET /api/health`

Check LLM connectivity.

**Response:** `200 OK`
```json
{
  "llm": {
    "ok": true,
    "models": ["qwen36-35b-a3b-q8", "another-model"]
  }
}
```

If the LLM is unreachable:
```json
{
  "llm": {
    "ok": false,
    "error": "Connection refused"
  }
}
```

---

## Error Format

All error responses use the SvelteKit error format:

```json
{
  "message": "Error description",
  "status": 400
}
```
