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

Clients requesting `x-clara-chat-stream: structured` also receive tool and
attachment events. Speech tools emit a canonical asset reference such as:

```json
{
  "type": "audio",
  "assetId": "uuid",
  "filename": "clara-speech.wav",
  "mimeType": "audio/wav",
  "url": "/api/assets/uuid",
  "transcript": "Hello",
  "source": "tool"
}
```

The audio part is stored in the assistant message before it is streamed, and is
retained on cancellation, replay and history reload. Retrieve audio through the
authenticated asset endpoint or the Clara pipe; clients derive the endpoint from
the asset ID rather than trusting a supplied playback URL.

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
| `PUT`    | `/api/sessions/<id>/messages`  | Replace all messages for history edits or legacy clients    |
| `POST`   | `/api/messages/<id>/reaction`  | Record a message reaction                                   |
| `GET`    | `/api/sessions/<id>/reactions` | List reactions for a session                                |

## Assets

| Method | Route              | Purpose                                                      |
| ------ | ------------------ | ------------------------------------------------------------ |
| `POST` | `/api/assets`      | Upload an image asset via `multipart/form-data` field `file` |
| `GET`  | `/api/assets/<id>` | Serve an asset                                               |

Assets are stored under the active user's `assets/` directory and referenced from chat message content.

`POST /api/chat/attachments` is the unified browser-chat upload endpoint. Its raw request body contains the file bytes; `Content-Type` carries the MIME type and `X-Clara-Filename` carries the URI-encoded filename. Still images enter the asset store; animated GIFs and other files stream into a unique `@/Incoming/Web/` path and return as durable external-context message parts. Video and GIF context is passed to compatible local inference backends as native temporal visual input.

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
| `GET`    | `/api/identity`                  | Read active identity content                    |
| `PUT`    | `/api/identity`                  | Save active identity content                    |
| `GET`    | `/api/health`                    | Check LLM connectivity                          |
| `GET`    | `/api/diagnostics`               | Runtime diagnostics                             |

User preferences include `contextSize` (a trusted context-capacity override; `0` uses current or recently cached router metadata) and `contextCompaction` with `enabled`, `reservePercent`, `keepRecentTokens`, and `summaryMaxTokens`. Router metadata is cached for at most 60 seconds and authoritative model removal invalidates it immediately. If no model limit or trusted override is available, chat and manual compaction fail closed instead of dispatching an unbounded request.

## Memory And Activity

| Method   | Route                                 | Purpose                                            |
| -------- | ------------------------------------- | -------------------------------------------------- |
| `GET`    | `/api/activity/stream`                | SSE stream of chat, LLM, tool, and system activity |
| `GET`    | `/api/memory/memories`                | List memories                                      |
| `POST`   | `/api/memory/memories`                | Create a memory                                    |
| `POST`   | `/api/memory/dedup-store`             | Deduplicate and store or reinforce a memory        |
| `PATCH`  | `/api/memory/memories/<id>`           | Update memory content, tags, or metadata           |
| `DELETE` | `/api/memory/memories/<id>`           | Delete a memory                                    |
| `POST`   | `/api/memory/memories/<id>/reinforce` | Reinforce a memory                                 |
| `GET`    | `/api/memory/stats`                   | Memory stats                                       |

`GET /api/memory/memories` accepts `q`, `limit`, `offset`, any additional query parameter as an exact metadata filter, and repeated or comma-separated `tag` values.

`POST /api/memory/memories` and `POST /api/memory/dedup-store` accept either `content` or `memory`, plus optional `tags: string[]` and `metadata: object`. Metadata is stored with the memory, not folded into the content text. Deduplication uses stable metadata such as `domain` and `symbol` to avoid reinforcing an unrelated memory with similar wording.

`POST /api/memory/dedup-store` also accepts optional `dedupFilters: object` when the caller needs to scope duplicate detection differently from the stored metadata. Use metadata field names with string values for exact matches; `tags` may be a string array. For example, a task that stores synthesized summaries can store full metadata while deduplicating only against prior summaries from the same source:

```json
{
  "memory": "Synthesized research summary...",
  "tags": ["research", "summary"],
  "metadata": {
    "subject": "CAT.3750.AS",
    "artifact_type": "summary",
    "source_task": "analyze-universe"
  },
  "dedupFilters": {
    "subject": "CAT.3750.AS",
    "artifact_type": "summary",
    "source_task": "analyze-universe"
  }
}
```

## Error Format

API errors are JSON objects:

```json
{
  "message": "Error description",
  "status": 400
}
```
