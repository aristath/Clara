# Web live updates

The browser uses one authenticated `/api/live/ws` WebSocket per tab for activity,
chat reply events, playbook output, and input/output meter samples. Components register local
listeners or logical subscriptions. Opening media, settings, diagnostics, or more
chat tabs does not consume persistent HTTP request slots. No cross-tab election or
worker is needed, and the direct HTTP address continues to work.

The Go transport reads the native in-memory activity buffer and committed chat
run events. A Go-only replacement restores run observations retained by the
surviving model host; activity reconnects with a new instance. A full application
restart uses Markdown transcripts and durable queue receipts for recovery.
Sending, steering, stopping, history edits, and other actions retain their HTTP
APIs. Finite playbook run receipts require the explicit `X-Clara-Run-Receipt: 1`
opt-in; a generic JSON Accept header does not change legacy streaming responses.
Existing HTTP chat streams, activity SSE, and audio SSE remain compatible for
external consumers. Terminal sockets have their own route through the same
same-origin, cookie-authenticated upgrade router. Shared Clara playbook execution remains
visible to profiles; caller-scoped live output is restricted to its owner/initiator.

## Protocol reference

This is a browser/client transport, not a model-facing tool. Writes continue to
use the existing HTTP endpoints; a subscription or reconnect never starts a
new generation. The socket requires a signed browser cookie and a same-origin
HTTP(S) Origin. It does not use the HTTP service-token authentication path.

Frames are JSON objects. The server's initial `hello` contains its `instance`.
For example, subscribe to an existing chat run with:

```json
{
  "type": "subscribe",
  "id": "chat-1",
  "channel": "chat",
  "sessionId": "existing-session-id",
  "runId": "existing-run-id",
  "after": 5
}
```

`id` is a client-chosen logical subscription ID. For chat, `after` is the last
applied event index, default -1 for replay from the beginning. `sessionId` is
required; omitted `runId` discovers the current run, with optional
`allowRecent: true` to include a retained completed run. A `subscribed` reply
contains run/assistant-row metadata or null when no matching replay is available.
An invalid cursor produces an error; reconcile saved history instead of starting
another run.

Other channel names are `activity`, `playbook`, `input`, and `output`.
Activity uses `instance` plus `after` for its saved activity cursor. Playbook
subscriptions use `playbookId` and the run ID from the finite HTTP receipt;
they replay the retained live buffer from its current beginning. Meter channels
need no run ID. `unsubscribe` takes the same logical `id`.

Tracked `activity`, `data`, `level`, and `end` frames carry a transport `seq`.
Acknowledge a consumed frame with `{"type":"ack","seq":123}`. That transport
sequence is distinct from a chat event's `eventIndex` and an activity event's
cursor. `data` contains a chunk of the existing chat NDJSON or playbook SSE text;
chunks need not end on an event boundary. Parse the reconstructed stream, not
each socket chunk as a complete event. `reset` describes why an activity cursor
needs reconciliation; `error` reports a subscription failure.

The full frame types are in [the shared live protocol](../apps/clara-ui/src/browser/live.js).
Server handling is in [live_socket.go](../packages/core/domains/live_socket.go), and the web client owns
reconnect/acknowledgements in [live-client.ts](../apps/clara-ui/src/live-client.js).

## Delivery and recovery

The `clara-live-v1` protocol has logical `subscribe`/`unsubscribe` requests and
per-frame acknowledgements. Chat metadata identifies the run, root assistant row,
and current assistant row. Ordered reply events are encoded using the existing
NDJSON format, so the existing reader continues to handle reasoning, tools, media,
steering splits, event-position deduplication, and completion.

Physical reconnect interrupts chat readers, which resume the same run and last
applied event position. It never submits a generation request. Activity subscriptions
resume using both an instance identifier and an event position. A restart, expired
buffer, or invalid position produces an explicit reset and authoritative snapshot
reconciliation. Missing run replay reconciles saved history and discovers current
server work. Server restart still uses the existing durable queue recovery policy.

The server sends heartbeats every ten seconds. The browser detects silent or
unestablished connections within 35 seconds, reconnects with bounded exponential
backoff and jitter, and rechecks on focus, visibility changes, and network recovery.
Healthy generations have no total response deadline. Finite chat HTTP requests
have a 45-second deadline and retain their request receipt for retry after an
uncertain acknowledgement. The UI distinguishes sending, queued/server-accepted,
generation activity, and a disconnected live connection.

Reply delivery has a 256 KiB acknowledgement window plus one bounded frame. Reply
frames are chunked, and a slow browser reader withholds acknowledgements until it
pulls more data. Replay is pulled from the original run ledger instead of copying
an entire backlog into a transport queue. Playbook event replay uses its existing
bounded in-memory buffer; reconnect resets the live view before replay, and transient token
snapshots replace earlier output rather than appending it again. Channels are served
in rotation. Audio
samples coalesce to their latest value and are unsubscribed while hidden. A client
that stops acknowledging is disconnected; its next subscription replays or
reconciles from authoritative state. None of these actions aborts server generation.

Queue discovery includes a cheap canonical file revision, so external file edits
are detected without downloading unchanged history on every poll. History refresh
notifications coalesce into one in-flight reconciliation per conversation, with a
follow-up read when updates arrive during that request.

Stream discovery releases its guard independently of transcript reconciliation.
Completed streamed rows remain protected while a snapshot merges; that protection
cannot clear a newer run's ownership. Existing history-generation and baseline
checks reject responses captured before a revert or edit.

## Verification

Browser tests use stubbed generation and temporary user files. They exercise the
same authenticated socket routes as production, including multiple tabs, incremental
replies, navigation/background work, silent stalls, network recovery, a restarted
server with saved partial output, expired activity replay, late snapshots during
revert, lost acknowledgements, media and tool events, and terminal coexistence.
Transport tests verify user filtering, invalid cursors, large reply replay under
backpressure, transient-sample coalescing, and subscription cleanup.

Run `npm test` and `npm run test:e2e` with the repository's supported Node version.
No live model prompts or GPU jobs are required.
