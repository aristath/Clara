# API reference

Clara serves native HTTP handlers below `/api` through
[Go application composition](../packages/core/application.go). The [generated route inventory](api-routes.md)
contains every current method/path pair and links to its handler. It is not an
OpenAPI specification; request schemas and validation remain in source.
This is the HTTP transport reference for clients and operators. Clara normally
uses the model-facing tools in the [tool guide](tools.md), whose JSON arguments
are not interchangeable with these HTTP request bodies. Feature guides document
the complete tool workflows.

## Authentication

Browser clients log in with a local user ID and four-digit PIN. `/api/auth/status`, `/api/auth/login`, `/api/auth/logout`, and `/api/users/active`
are public browser-auth routes. Mobile challenge, authentication and one-use
session handoff endpoints admit device proof without a browser login. Display
open/gallery endpoints require their separate phone bearer credential. Other
routes require signed login cookies or a trusted service credential. Trusted requests may send `X-Clara-Service-Token` or
`Authorization: Bearer ...`, using the token in `~/.clara/shared/service-auth.json`.
`X-Clara-Service-User` selects the service user only for an authenticated service
request; authenticated browser identity takes precedence.

Memory routes, `/api/playbook-queue`, and `/api/chat/media` additionally admit verified loopback internal
requests. That exception is based on the server's socket marker, not a caller's
claim in a header. Paired wrappers establish device-bound web cookies through expiring one-use handoffs. See [profiles](users.md) and [wrapper authentication](android-replacement.md).

Errors are normally JSON `{message: ...}` with an HTTP status. Chat can also emit
streamed errors after its response begins. Most request bodies have a 50 MiB
server cap; `/api/chat/attachments` streams bytes with its own validation.

## Chat submission and queue

The web composer uses `POST /api/chat/queue`. It persists the receipt before HTTP
202, accepts `requestId`, multipart `content`, optional `sessionId`, `agentId`,
`skillId`, and `temperature`, and creates a session when necessary. Reusing a
request ID is idempotent. `GET /api/chat/queue?sessionId=...` reads entries;
POST with `sessionId`/`retryId` retries a failed entry. See [chat queue](chat-queue.md).

Direct `POST /api/chat` accepts:

```json
{
  "sessionId": "existing-session-id",
  "messages": [{ "role": "user", "content": { "version": 1, "parts": [{ "type": "text", "text": "Hello" }] } }],
  "temperature": 0.7
}
```

`messages` is required. `sessionId`, `agentId`, `skillId`, `temperature`, and
`maxTokens` are optional. There is no run-mode field. Without a session the run
is ephemeral; with a session it is persisted. A locked session yields 423;
an active run on the same session yields 409.

`POST /api/chat/steer` delivers an additional message to an active persistent run;
it is distinct from queueing a future turn. Session creation, messages, reactions,
archive/privacy, and unlock endpoints are listed in [the inventory](api-routes.md).
The HTTP messages GET returns the transcript array. The [shared client](../apps/clara-ui/src/browser/client.js) defines the web request and response shapes.

## Web live delivery

The web app shares one authenticated `/api/live/ws` connection per tab. The
`clara-live-v1` protocol multiplexes existing activity, chat, playbook, and meter
subscriptions with heartbeat, replay/reset, and acknowledgement frames. Same-origin
cookie authentication matches the terminal socket. See [web live updates](web-live-updates.md)
for ownership, backpressure, and snapshot reconciliation. Durable writes remain HTTP.
WebSocket upgrades require a matching HTTP(S) Origin and a signed browser cookie;
the HTTP service-token headers alone do not authenticate those sockets.

`POST /api/playbooks/:id/run` and its GET discovery endpoint accept
`X-Clara-Run-Receipt: 1` to return a finite `{playbookRunId}` receipt; the web
subscribes to that run over its live socket. Existing consumers without that explicit opt-in
continue to receive the original SSE response.
The GET receipt contains `playbookRunId: null` when no visible active run exists.

## Chat streams

Both POST and reconnect GET return `application/x-ndjson` chat events.

Structured events are defined by [ChatStreamEvent](../apps/clara-ui/src/browser/types.d.ts)
and encoded/parsed in [streams.js](../apps/clara-ui/src/browser/streams.js). They include
`text`, `notice`, `context`, `tool_call`, `tool_result`, `image`, `audio`, `video`, `steer`,
and `error`. Each event can include `eventIndex`.

```jsonl
{"type":"text","text":"Hello","eventIndex":0}
{"type":"tool_call","id":"call-id","name":"read_file","args":{"path":"@/example.txt"},"eventIndex":1}
{"type":"tool_result","id":"call-id","name":"read_file","result":"contents","eventIndex":2}
{"type":"context","usage":{"totalTokens":2048},"eventIndex":3}
```

Attachment events reference owned assets, with filename/MIME and optional speech
transcript. Parts are persisted before publication. Clients derive authenticated
playback/download endpoints from asset IDs.

The stream headers include `X-Chat-Run-Id`, `X-Assistant-Message-Id`, and
`X-Chat-Original-Assistant-Message-Id`. Reconnect with `GET /api/chat?runId=...`
or `sessionId`, using `afterEventIndex` to replay only later events.
`includeRecent=1` permits a recent completed run when reconnecting by session;
204 means no eligible run. `DELETE /api/chat` explicitly cancels and returns 204
when successful or 404 when no cancellable run exists. A stream disconnect alone
is not cancellation.

Structured HTTP streams advertise `X-Clara-Chat-Liveness: 1`, flush an initial blank
line, and send blank heartbeats every 10 seconds, including while thinking or
waiting for tools. A final `{"type":"stream_end"}` line confirms completion.
These transport frames are not conversation events and have no event index.
The shared HTTP stream reader reconnects to the same run and cursor after 45 seconds without
bytes, or after EOF without the advertised completion marker. Connection
establishment and transcript reconciliation also have a 45-second transport
deadline; healthy generation has no time limit. Older servers without the
liveness header retain their EOF-based behavior.
The current web app uses the live WebSocket instead, with a 35-second heartbeat
watchdog; these HTTP liveness rules remain available to other clients.

Context uses a rolling window without summary or snapshot events. Current clients
ignore retired compaction events and load the original transcript directly.
The context-summary endpoint returns an empty list for older clients; current
clients do not fetch it. Retired compaction and embedding-index writes return HTTP 410.
See [chat](chat.md) for transcript preservation, privacy, and recovery.

## Attachments and files

The [media library](media-library.md#api) adds paginated, filtered inventory and
authenticated filename/description/person-name/tag editing and delete operations for saved outputs and breathing presets.
It preserves existing asset IDs and `/api/assets/:id` links.

`POST /api/assets` accepts multipart file uploads with field `file`. Images follow
the existing image-normalization path; other files retain their uploaded bytes.
`GET /api/assets` lists owned assets; `/api/assets/[id]` serves bytes or metadata
with `?meta=1`.

`POST /api/chat/attachments` accepts raw bytes, MIME in `Content-Type`, and a
URI-encoded filename in `X-Clara-Filename`. All file types become user-owned assets
under `users/<user-id>/assets/`, including uploads selected in the Android wrapper.
Still images retain image parts; GIF/video/audio/documents retain untrusted external
context with an `@/users/<user-id>/assets/` URI. Non-image bytes are streamed unchanged
with their original filename, MIME type, size and hash recorded in the asset metadata.
Video/GIF requires a compatible inference backend. Existing `Incoming` links remain readable.
Files listing, text read/write, raw bytes, and upload endpoints
are in [the route inventory](api-routes.md#files).

In the web Files browser, click Name, Size or Updated to sort the current folder;
click again to reverse the order. Size starts largest first and Updated uses the
last-modified date, newest first. Folders stay grouped first, and the selected
ordering carries across folder navigation and refreshes.

## Other domains

- `/api/settings` and its save endpoints separate device settings/preferences.
  Agent/skill and versioned identity routes support instruction/profile management.
  See [configuration](configuration.md), [agents](agents.md), [skills](skills.md), [identity](identity.md).
- `/api/todos`, `/api/events`, and `/api/calendar` own todo/event CRUD and combined
  calendar views. See [events and todos](events-todos.md).
- `/api/automations` owns rule CRUD/archive/restore and durable run decisions.
  Revision checks protect concurrent edits. See [automations](automations.md).
- `/api/memory/configuration` reports resolved collection locations and inherited non-secret settings defaults without initializing storage.
- `/api/memory/memories` supports list/create; `/api/memory/memories/:id` supports
  read/update. These routes use the Songya catalogue and retained MCP writer;
  stats and recall preview remain available under `/api/memory/`. Administration,
  including deletion, opens Songya. The retired memory-store/dedup/reinforcement
  endpoints are not application APIs. See [memory](memory.md).
- `/api/activity/stream` emits SSE envelopes and keepalives; `/api/health` reports
  dependency readiness and `/api/diagnostics` returns a richer diagnostic view.
  Neither is a public unauthenticated liveness endpoint. See [run logging](run-logging.md).
- `/api/audio` owns host devices, microphone testing, voice status/focus,
  playback, breathing, and numeric meters. See [voice](voice.md), [breathing](breathing.md).
- `/api/mobile` exposes QR pairing, device proof, browser handoff, status and profile-scoped device revocation. See [wrapper authentication](android-replacement.md).

The [complete inventory](api-routes.md) is checked against source with `npm run docs:check`.
