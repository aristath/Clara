# Chat message queue

The web composer stays editable while Clara is working. Send saves each chat message
in private files under the requesting user's `chats/.queue/` before returning HTTP 202. Pending messages
are server-owned: refreshing, closing the browser, and restarting Clara do not discard them.
The server returns acknowledgement only after the conversation and its queue receipt are durably saved.
The same server queue also resumes [conversation goals](chat-goals.md). Internal
goal entries stay out of the composer queue and never create user transcript rows.
Real messages take priority over background goal continuations.
The browser labels requests **Sending** until the server acknowledges them, and
loads acknowledged **Queued** messages from the server.

The composer shows processing activity as soon as the server queue marks a message
running, even before the browser connects to its response stream or receives text.
The queue exposes the run's current `phase`: `preparing` or `responding`
(null for entries without an active run). Status polling restores the current phase after a
refresh, and the Stop button remains available while the stream is connecting.

Messages run in order within a conversation after its current turn finishes. Separate
conversations can run concurrently. Future queued messages stay outside the transcript
and model context until their turn, so they cannot leak into an earlier response.
Locked and archived conversations retain pending messages and resume when reopened.
The queue's content is hidden while a private conversation is locked.
This describes ordinary queued sends. A separate steering action delivers a
new message to an active response at a model-step boundary; that message is
persisted immediately and deliberately becomes part of the current run. See
[chat steering](chat.md#sending-queueing-and-steering).

Repeated requests with the same request ID return the original receipt. Recovery and
Retry reuse an already persisted user message instead of appending it again. Startup
recovers interrupted queue entries from files; completed runs are recognized without
rerunning them. Failed entries remain available with **Retry** and hold later messages
behind them. Stopping a current response cancels it and permits the next queued message.
Clearing or deleting a conversation also removes its pending queue entries.

`POST /api/chat/queue` accepts `requestId`, `content`, an optional `sessionId` (omitting
it creates a conversation), and optional `temperature`, `agentId`, and `skillId`.
`GET /api/chat/queue?sessionId=...` lists pending/running/failed messages.
`POST /api/chat/queue` with `sessionId` and `retryId` retries a failed entry.
All three operations use Clara's existing authentication and per-user conversation files.
The existing chat stream endpoint reconnects to the server-owned run.

`requestId` is a stable caller-generated string of 1–120 ASCII letters, numbers,
underscores, or dashes. Reuse the same ID/content/session when retrying a send
whose acknowledgement was lost; a conflicting reuse returns 409. The normal
queue response contains the accepted `message` with numeric queue `id`,
`requestId`, `sessionId`, status, and eventual `messageId`/`runId`/phase.
GET returns `{ messages, historyRevision, run, pendingSteerIds }`; `run` also
covers internal goal responses whose queue entries are hidden. Retry uses the
numeric queue receipt `retryId`, not a chat message ID or run UUID.

These endpoints are transport APIs used by clients, not model-facing tools for
Clara to send another user message to herself. Clara tracks her work through
the [goal tools](chat-goals.md) and [tool jobs](tool-jobs.md).

Uploads finish before their message is submitted, and their resulting server-owned
attachment IDs are saved with that message. Local slash commands such as `/model`
and `/new` remain UI commands; skill requests use the durable chat queue.
