# Run Logging

Task and autonomy execution write filesystem logs for debugging and auditing. Task summary state lives in app SQLite; chat stream summaries live in the active user's chat history database.

## Filesystem Logs

Run logs are stored under:

```text
~/.assistant/run-logs/<run-id>/
```

Each directory contains numbered files such as `001.log`, `002.log`, and so on. Files rotate at about 128,000 characters to avoid unbounded single-file logs.

## Log Entries

Each entry records an ISO timestamp, event type, optional step metadata, and content:

```text
================================================================================
2026-05-05T09:00:00.000Z | step_start
step:  research
label: Research Security
loop:  symbols/0
---
<content>
================================================================================
```

Common event types:

| Event | Meaning |
|---|---|
| `run_start` | Task started |
| `run_end` | Task completed |
| `run_error` | Task failed |
| `run_cancelled` | Task was cancelled |
| `step_start` | Step began |
| `step_end` | Step completed |
| `step_error` | Step failed |
| `step_cancelled` | Step was cancelled |
| `user_prompt` | Prompt sent to the model |
| `llm_response` | Model response |
| `tool_call` | Tool call arguments |
| `tool_result` | Tool result |
| `shell_command` | Shell command |
| `shell_result` | Shell output |

Task steps use their task step id as the log directory. Autonomy turns use a
single `turn` step and record the prompt, model response, tool calls, tool
results, and errors for that idle turn. The `system.heartbeat` liveness signal
does not create run logs.

## Live Run Streams

`src/lib/server/tasks/live-run-streams.ts` is an in-memory SSE replay buffer for manual task runs. It is separate from filesystem logs and durable run state.

Key behavior:

- Stores at most 1000 structural events per run.
- Does not store every `node:token` event; it stores the latest token buffer instead.
- Lets `GET /api/tasks/<id>/run` reconnect to active or recent runs.
- Removes completed runs after a short TTL.

## Run History Views

`src/lib/server/observability/chat-run-history.ts` records chat runs in `chat_run_records` and `chat_run_events` in the active user's `.sessions.sqlite`. Task run records come from the device-wide app database. `GET /api/runs` merges those two sources into one UI view.

Task run events are also the resume source after a reboot. A resumed run records `run_start` with `resumed: true` and `resumeStepCount` set to the number of completed step outputs being reused.

## Debugging Failed Runs

1. Find the run id from the UI, scheduler snapshot, or API response header.
2. Open `~/.assistant/run-logs/<run-id>/`.
3. Read the last numbered log first.
4. If the browser lost the stream, reconnect through `GET /api/tasks/<id>/run` while the run is still in the live stream buffer.
