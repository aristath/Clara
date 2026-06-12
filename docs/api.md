# API Reference

All endpoints live under `/api`. Route handlers are intentionally thin; the runtime logic lives in `src/lib/server`.

## Chat

### `POST /api/chat`

Start a chat run and stream JSON-lines events. With a `sessionId`, the assistant message is persisted while streaming. Without a `sessionId`, the run is ephemeral.

```json
{
  "sessionId": "uuid",
  "agentId": "researcher",
  "mode": "standard",
  "messages": [
    {
      "role": "user",
      "content": {
        "version": 1,
        "parts": [{ "type": "text", "text": "Hello" }]
      }
    }
  ]
}
```

The response is `application/x-ndjson`. Each line is one JSON event:

```json
{ "type": "text", "text": "raw model text, including <think> blocks and tool-call traces" }
{ "type": "context", "usage": { "model": "qwen", "requestIndex": 1, "totalTokens": 12345 } }
{ "type": "compact", "payload": "base64-json" }
{ "type": "error", "error": "message" }
```

### `GET /api/chat`

Reconnect to an active or recently completed chat run by `runId` or `sessionId`.

### `DELETE /api/chat`

Cancel an active chat run by `runId` or `sessionId`.

## Sessions And Messages

| Method   | Route                          | Purpose                                                     |
| -------- | ------------------------------ | ----------------------------------------------------------- |
| `GET`    | `/api/sessions`                | List active sessions; `?archived=1` lists archived sessions |
| `POST`   | `/api/sessions`                | Create a session                                            |
| `GET`    | `/api/sessions/<id>`           | Read a session                                              |
| `PUT`    | `/api/sessions/<id>`           | Rename, change agent, archive, or unarchive                 |
| `DELETE` | `/api/sessions/<id>`           | Delete a session and messages                               |
| `GET`    | `/api/sessions/<id>/messages`  | Read messages                                               |
| `POST`   | `/api/sessions/<id>/messages`  | Append one message                                          |
| `PUT`    | `/api/sessions/<id>/messages`  | Replace all messages, used after compaction                 |
| `POST`   | `/api/messages/<id>/reaction`  | Record a message reaction                                   |
| `GET`    | `/api/sessions/<id>/reactions` | List reactions for a session                                |

## Assets

| Method | Route              | Purpose                                                      |
| ------ | ------------------ | ------------------------------------------------------------ |
| `POST` | `/api/assets`      | Upload an image asset via `multipart/form-data` field `file` |
| `GET`  | `/api/assets/<id>` | Serve an asset                                               |

Assets are stored under the active user's `assets/` directory and referenced from chat message content.

## Tasks

| Method   | Route                      | Purpose                                                                |
| -------- | -------------------------- | ---------------------------------------------------------------------- |
| `GET`    | `/api/tasks`               | List core and user task definitions                                    |
| `POST`   | `/api/tasks`               | Create a disabled user task from `{ "name": "..." }`                   |
| `GET`    | `/api/tasks/<id>`          | Read one task, including its Markdown source                           |
| `PUT`    | `/api/tasks/<id>`          | Save `{ "markdown": "..." }` to `~/.clara/tasks` and resync scheduling |
| `DELETE` | `/api/tasks/<id>`          | Delete a local task file or local Core override and resync scheduling  |
| `GET`    | `/api/tasks/<id>/validate` | Lint a task's step structure, references, and schedule                 |
| `POST`   | `/api/tasks/<id>/run`      | Queue a manual run and stream live SSE events                          |
| `GET`    | `/api/tasks/<id>/run`      | Reconnect to an active or recently completed manual live stream        |
| `DELETE` | `/api/tasks/<id>/run`      | Cancel active work for this task id                                    |

Tasks load from `data/tasks/*.md` first and `~/.clara/tasks/*.md` second. A
local file with the same id as a Core task replaces the Core task at runtime.
Saving a Core task through the API writes that local file; it does not modify
the repo file.

Return scheduler state from `~/.clara/app.sqlite` plus the central agent busy state.

### `POST /api/scheduler`

Queue one or more task runs without involving the LLM.

```json
{
  "task": "securities-research-query-one",
  "inputs": {
    "symbol": "EXAMPLE.US",
    "name": "Example Company"
  },
  "title": "Research EXAMPLE.US",
  "dedupe_key": "securities-research-query-one:EXAMPLE.US",
  "priority": 0,
  "eligible_at": 1714464000000
}
```

Batch form:

```json
{
  "items": [
    { "task": "worker", "inputs": { "symbol": "EXAMPLE.US" }, "dedupe_key": "worker:EXAMPLE.US" },
    { "task": "worker", "inputs": { "symbol": "SAMPLE.EU" }, "dedupe_key": "worker:SAMPLE.EU" }
  ]
}
```

The response includes queued `item` or `items` with `id`, `scheduleId`, `taskId`, `runAsUserId`, `inputs`, `dedupeKey`, `priority`, `status`, and `eligibleAt`.
`eligible_at` and `eligibleAt` are stored and returned as epoch milliseconds. Epoch seconds are accepted at the API boundary and normalized to milliseconds.

## Configuration And Metadata

| Method   | Route                            | Purpose                                         |
| -------- | -------------------------------- | ----------------------------------------------- |
| `GET`    | `/api/settings`                  | Read effective settings                         |
| `POST`   | `/api/settings/device`           | Save device-wide runtime settings               |
| `POST`   | `/api/settings/user-preferences` | Save active user's preferences                  |
| `GET`    | `/api/agents`                    | List agents                                     |
| `GET`    | `/api/skills`                    | List skills                                     |
| `POST`   | `/api/skills`                    | Create a user skill                             |
| `GET`    | `/api/skills/<id>`               | Read one skill                                  |
| `PUT`    | `/api/skills/<id>`               | Update a user skill                             |
| `DELETE` | `/api/skills/<id>`               | Delete or disable a skill                       |
| `GET`    | `/api/auth/status`               | Read login state and public profile list        |
| `POST`   | `/api/auth/login`                | Login with username and PIN                     |
| `POST`   | `/api/auth/logout`               | Clear the login cookie                          |
| `GET`    | `/api/users`                     | List local profiles                             |
| `GET`    | `/api/users/me`                  | Read active profile details                     |
| `PUT`    | `/api/users/me`                  | Update active profile name or PIN               |
| `POST`   | `/api/users/active`              | Login-compatible active profile switch with PIN |
| `GET`    | `/api/identity`                  | Read active identity files                      |
| `PUT`    | `/api/identity`                  | Save active identity files                      |
| `GET`    | `/api/health`                    | Check LLM connectivity                          |
| `GET`    | `/api/diagnostics`               | Runtime diagnostics                             |

## Memory And Activity

| Method   | Route                                 | Purpose                                                  |
| -------- | ------------------------------------- | -------------------------------------------------------- |
| `GET`    | `/api/activity/stream`                | SSE stream of chat, LLM, tool, task, and system activity |
| `GET`    | `/api/memory/memories`                | List memories                                            |
| `POST`   | `/api/memory/memories`                | Create a memory                                          |
| `POST`   | `/api/memory/dedup-store`             | Deduplicate and store or reinforce a memory              |
| `PATCH`  | `/api/memory/memories/<id>`           | Update memory content, tags, or metadata                 |
| `DELETE` | `/api/memory/memories/<id>`           | Delete a memory                                          |
| `POST`   | `/api/memory/memories/<id>/reinforce` | Reinforce a memory                                       |
| `GET`    | `/api/memory/stats`                   | Memory stats                                             |

`GET /api/memory/memories` accepts `q`, `limit`, `offset`, any additional query parameter as an exact metadata filter, and repeated or comma-separated `tag` values.

`POST /api/memory/memories` and `POST /api/memory/dedup-store` accept either `content` or `memory`, plus optional `tags: string[]` and `metadata: object`. Metadata is stored with the memory, not folded into the content text. Deduplication uses stable metadata such as `domain` and `symbol` to avoid reinforcing an unrelated memory with similar wording.

`POST /api/memory/dedup-store` also accepts optional `dedupFilters: object` when the caller needs to scope duplicate detection differently from the stored metadata. Use metadata field names with string values for exact matches; `tags` may be a string array. For example, a task that stores synthesized summaries can store full metadata while deduplicating only against prior summaries from the same source:

```json
{
  "memory": "Synthesized research summary...",
  "tags": ["research", "summary"],
  "metadata": {
    "subject": "EXAMPLE.US",
    "artifact_type": "summary",
    "source_task": "analyze-universe"
  },
  "dedupFilters": {
    "subject": "EXAMPLE.US",
    "artifact_type": "summary",
    "source_task": "analyze-universe"
  }
}
```

## Telegram

| Method | Route                  | Purpose                     |
| ------ | ---------------------- | --------------------------- |
| `POST` | `/api/telegram/send`   | Send a Telegram message     |
| `GET`  | `/api/telegram/status` | Read Telegram bridge status |

## Error Format

API errors are JSON objects:

```json
{
  "message": "Error description",
  "status": 400
}
```
