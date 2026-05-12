# API Reference

All endpoints live under `/api`. Route handlers are intentionally thin; the runtime logic lives in `src/lib/server`.

## Chat

### `POST /api/chat`

Start a chat run and stream plain text chunks. With a `sessionId`, the assistant message is persisted while streaming. Without a `sessionId`, the run is ephemeral.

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

The response is `text/plain` with raw model text, `<think>...</think>` reasoning blocks, tool-call notices, and `__COMPACT__:<base64-json>` compaction signals.

### `GET /api/chat`

Reconnect to an active or recently completed chat run by `runId` or `sessionId`.

### `DELETE /api/chat`

Cancel an active chat run by `runId` or `sessionId`.

## Sessions And Messages

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/sessions` | List active sessions; `?archived=1` lists archived sessions |
| `POST` | `/api/sessions` | Create a session |
| `GET` | `/api/sessions/<id>` | Read a session |
| `PUT` | `/api/sessions/<id>` | Rename, change agent, archive, or unarchive |
| `DELETE` | `/api/sessions/<id>` | Delete a session and messages |
| `GET` | `/api/sessions/<id>/messages` | Read messages |
| `POST` | `/api/sessions/<id>/messages` | Append one message |
| `PUT` | `/api/sessions/<id>/messages` | Replace all messages, used after compaction |
| `POST` | `/api/messages/<id>/reaction` | Record a message reaction |
| `GET` | `/api/sessions/<id>/reactions` | List reactions for a session |

## Assets

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/assets` | Upload an image asset via `multipart/form-data` field `file` |
| `GET` | `/api/assets/<id>` | Serve an asset |

Assets are stored under the active user's `assets/` directory and referenced from chat message content.

## Tasks

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/tasks` | List core and user task definitions |
| `POST` | `/api/tasks` | Create a disabled user task from `{ "name": "..." }` |
| `GET` | `/api/tasks/<id>` | Read one task, including its Markdown source |
| `PUT` | `/api/tasks/<id>` | Save `{ "markdown": "..." }` for a user task and resync scheduling |
| `DELETE` | `/api/tasks/<id>` | Delete a user task and resync scheduling |
| `GET` | `/api/tasks/<id>/validate` | Lint a task's step structure, references, and schedule |
| `POST` | `/api/tasks/<id>/run` | Queue a manual run and stream live SSE events |
| `GET` | `/api/tasks/<id>/run` | Reconnect to an active or recently completed manual live stream |
| `DELETE` | `/api/tasks/<id>/run` | Cancel active work for this task id |

Core tasks from `data/tasks/*.md` are read-only through the API. User tasks are stored as Markdown files in `~/.assistant/tasks/*.md`.

Manual run request body:

```json
{
  "mode": "balanced",
  "inputs": {
    "symbol": "EXAMPLE.US"
  }
}
```

Manual run events are `text/event-stream` frames. A queued run emits a waiting event with `reason: "work_queue"` before the scheduler claims it:

```text
data: {"type":"node:waiting","id":"queued","label":"Research","reason":"work_queue"}
data: {"type":"node:start","id":"research","label":"Research"}
data: {"type":"node:waiting","id":"research","label":"Research","reason":"agent_idle"}
data: {"type":"node:token","id":"research","text":"Researching..."}
data: {"type":"node:complete","id":"research","label":"Research","output":"..."}
data: {"type":"node:error","id":"research","label":"Research","error":"..."}
data: {"type":"magi:output","id":"decision","label":"Decision","output":"..."}
data: {"type":"done"}
```

## Scheduler

### `GET /api/scheduler`

Return scheduler state from `~/.assistant/app.sqlite` plus the central agent busy state.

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

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/settings` | Read effective settings |
| `POST` | `/api/settings/device` | Save device-wide runtime settings |
| `POST` | `/api/settings/user-preferences` | Save active user's preferences |
| `GET` | `/api/agents` | List agents |
| `GET` | `/api/skills` | List skills |
| `POST` | `/api/skills` | Create a user skill |
| `GET` | `/api/skills/<id>` | Read one skill |
| `PUT` | `/api/skills/<id>` | Update a user skill |
| `DELETE` | `/api/skills/<id>` | Delete or disable a skill |
| `GET` | `/api/users` | List local profiles |
| `GET` | `/api/users/active` | Read active profile |
| `POST` | `/api/users/active` | Switch active profile |
| `GET` | `/api/identity` | Read active identity files |
| `POST` | `/api/identity` | Save active identity files |
| `GET` | `/api/health` | Check LLM connectivity |
| `GET` | `/api/diagnostics` | Runtime diagnostics |

## Memory And Activity

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/activity/stream` | SSE stream of chat, LLM, tool, task, and system activity |
| `GET` | `/api/memory/memories` | List memories |
| `POST` | `/api/memory/memories` | Create a memory |
| `POST` | `/api/memory/dedup-store` | Deduplicate and store or reinforce a memory |
| `DELETE` | `/api/memory/memories/<id>` | Delete a memory |
| `POST` | `/api/memory/memories/<id>/reinforce` | Reinforce a memory |
| `GET` | `/api/memory/projection` | Projection data |
| `GET` | `/api/memory/stats` | Memory stats |

`GET /api/memory/memories` accepts `q`, `limit`, `offset`, `sector`, and exact metadata filters: `domain`, `symbol`, `kind`, `theme`, and repeated or comma-separated `tag` values.

`POST /api/memory/memories` and `POST /api/memory/dedup-store` accept either `content` or `memory`, plus optional `tags: string[]` and `metadata: object`. Metadata is stored with the memory, not folded into the content text. Deduplication uses stable metadata such as `domain` and `symbol` to avoid reinforcing an unrelated memory with similar wording.

## Telegram And Browser

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/telegram/send` | Send a Telegram message |
| `GET` | `/api/telegram/status` | Read Telegram bridge status |
| `POST` | `/api/browser/open` | Open persistent browser page |
| `POST` | `/api/browser/observe` | Observe browser state |
| `POST` | `/api/browser/close` | Close browser |
| `GET` | `/api/browser/vnc` | Browser VNC metadata |
| `GET` | `/api/vnc` | VNC metadata |

## Error Format

SvelteKit errors are JSON objects:

```json
{
  "message": "Error description",
  "status": 400
}
```
