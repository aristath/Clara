# Run Logging

Pipeline execution writes filesystem logs for debugging and auditing. Chat and pipeline runs also write summary records into the active user's run-history database.

## Filesystem Logs

Pipeline logs are stored under:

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
| `run_start` | Pipeline started |
| `run_end` | Pipeline completed |
| `run_error` | Pipeline failed |
| `run_cancelled` | Pipeline was cancelled |
| `step_start` | Step began |
| `step_end` | Step completed |
| `step_error` | Step failed |
| `user_prompt` | Prompt sent to the model |
| `llm_response` | Model response |
| `tool_call` | Tool call arguments |
| `tool_result` | Tool result |
| `shell_command` | Shell command |
| `shell_result` | Shell output |

## Run Registry

`src/lib/server/run-registry.ts` is an in-memory SSE replay buffer for manual pipeline runs. It is separate from filesystem logs.

Key behavior:

- Stores at most 1000 structural events per run.
- Does not store every `node:token` event; it stores the latest token buffer instead.
- Lets `GET /api/pipelines/<id>/run` reconnect to active or recent runs.
- Removes completed runs after a short TTL.

## Run History

`src/lib/server/run-history.ts` records chat and pipeline runs in the active user's `.sessions.sqlite`. This supports the UI run history list without reading filesystem logs.

## Debugging Failed Runs

1. Find the run id from the UI, scheduler snapshot, or API response header.
2. Open `~/.assistant/run-logs/<run-id>/`.
3. Read the last numbered log first.
4. If the browser lost the stream, reconnect through `GET /api/pipelines/<id>/run` while the run is still in the registry.
