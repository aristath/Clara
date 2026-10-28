# Run logging and diagnostics

Runtime state, durable records, and live activity answer different
questions. A live stream is not the durable source of truth.

## Investigating a run as Clara

Start with the identifier for the operation being checked. For a tool job, use
`tool_job_status({"job_id":"accepted-job-id"})`; for a playbook, use
`read_playbook_run({"run_id":"run-id"})`. Read the retained result/arguments
with `read_tool_result` when a bounded response supplies a reference. Use
`search_previous_chats` and `read_chat_messages` for conversational context.
These records establish status and actual saved output; a log line saying an
operation started does not establish completion.

## Durable state

Chat messages live in the requesting user's `chats/<id>.md`. Run records, replay
events, queues, tool-result overflow, and recovery manifests live in private files
under `chats/`. Automation rules/runs/events/decisions use the per-user file-backed
automation store described in [automation storage](automation-storage.md).
Startup reconciles interrupted chat state;
queue recovery retains acknowledged messages. See [chat](chat.md),
[chat queue](chat-queue.md), and [automations](automations.md).

Autonomy uses internal persistent chat runs. It remains searchable but is omitted
from ordinary run-history UI. Notifications have their own delivery acknowledgements;
queueing an alert or phone command is not evidence of device execution.

The device-wide [playbook queue](playbook-queue.md) stores playbook run summaries,
steps, and structural events in server-owned `playbook-runtime/` files. The Runs interface combines these
with chat run records.

## Live activity

`GET /api/activity/stream` emits SSE envelopes with sequence, ISO timestamp, type,
and payload. It filters user-owned activity and uses a 15-second keepalive.
The bounded in-memory activity buffer resets on restart; it is not an audit database.
[activity.ts](../src/lib/server/observability/activity.ts) owns it and the process
[heartbeat](heartbeat.md). Chat response streams use NDJSON separately.

## Other inspection data

Other useful inspection data includes transient context-recovery activity and full
overflow result sections in canonical chats with expiry metadata, Himalaya result files, and
`edge/tls-events.log`. See [storage](storage.md) for owners.

## Operator checks

Use authenticated `/api/health` and `/api/diagnostics` for dependency status, the
chat stream/session transcript for a particular response, and user-service
journals for process startup/exit. Match host, checkout SHA, unit `ExecStart`, and
served assets before claiming a release is active. [Operations](operations.md)
provides the production commands. Logs can contain prompts/tool data; share a
redacted extract rather than raw credentials or personal content.
