# Chat message queue

The web composer stays editable while Clara is working. Send saves each chat message
in the requesting user's SQLite database before returning HTTP 202. Pending messages
are server-owned: refreshing, closing the browser, and restarting Clara do not discard them.
Creating a conversation and saving its first message happen in the same transaction.
The same server queue also resumes [conversation goals](chat-goals.md). Internal
goal entries stay out of the composer queue and never create user transcript rows.
Real messages take priority over background goal continuations.
The browser labels requests **Sending** until the server acknowledges them, and
loads acknowledged **Queued** messages from the server.

The composer shows processing activity as soon as the server queue marks a message
running, even before the browser connects to its response stream or receives text.
The queue exposes the run's current `phase`: `preparing`, `compacting`, or `responding`
(null for entries without an active run). Automatic compaction displays
**Compacting conversation...**. Status polling restores the current phase after a
refresh, and the Stop button remains available while the stream is connecting.

Messages run in order within a conversation after its current turn finishes. Separate
conversations can run concurrently. Future queued messages stay outside the transcript
and model context until their turn, so they cannot leak into an earlier response.
Locked and archived conversations retain pending messages and resume when reopened.
The queue's content is hidden while a private conversation is locked.

Repeated requests with the same request ID return the original receipt. Recovery and
Retry reuse an already persisted user message instead of appending it again. Startup
recovers interrupted queue entries from SQLite; completed runs are recognized without
rerunning them. Failed entries remain available with **Retry** and hold later messages
behind them. Stopping a current response cancels it and permits the next queued message.
Clearing or deleting a conversation also removes its pending queue entries.

`POST /api/chat/queue` accepts `requestId`, `content`, an optional `sessionId` (omitting
it creates a conversation), and optional `temperature`, `agentId`, and `skillId`.
`GET /api/chat/queue?sessionId=...` lists pending/running/failed messages.
`POST /api/chat/queue` with `sessionId` and `retryId` retries a failed entry.
All three operations use Clara's existing authentication and per-user database.
The existing chat stream endpoint reconnects to the server-owned run.

Uploads finish before their message is submitted, and their resulting server-owned
attachment IDs are saved with that message. Local slash commands such as `/model`
and `/new` remain UI commands; skill requests use the durable chat queue.
