# Heartbeat

The proactive heartbeat is Clara's device-local loop for time-sensitive work.
It is separate from the activity heartbeat used by observability and LEDs.

## Responsibilities

The heartbeat owns only operational lifecycle:

- expire short-term working memories whose `active_until` has passed
- claim due proactive actions from `app.sqlite`
- check the central `isAgentBusy` gate before running due actions
- execute one due action per tick
- mark actions done, retry transient failures, or mark permanent errors

It does not own semantic memory. Short-term facts are stored through the
`MemoryStore` abstraction, currently Mem0 backed by Postgres/pgvector.

## Storage

```text
mem0
  semantic content:
    "John has a project planning meeting on 2030-01-15 at 15:00 UTC."

~/.assistant/app.sqlite
  working_memories:
    memory_id, user_id, status, event_at, active_until

  proactive_actions:
    id, user_id, memory_id, kind, due_at, status, payload_json, attempts
```

`working_memories` is the lifecycle index for short-term memories. The content
lives in Mem0. Chat context includes working memories whose active span overlaps
the configured rolling window.

`proactive_actions` is the clock and delivery state. It is SQLite because due
times, claims, retries, and completion status need exact queries.

## Working Memory

Working memories are stored in Mem0 with metadata:

```json
{
  "kind": "short_term",
  "memory_scope": "working",
  "event_at": "2030-01-15T15:00:00.000Z",
  "active_until": "2030-01-16T22:00:00.000Z"
}
```

The app uses `memory_scope: "working"` to identify the short-term lifecycle.
Working memories inside the configured rolling window are injected into chat as
a separate `# Working Memory` block. They can also appear in `# Relevant Memory`
when semantic retrieval finds them relevant.

When `active_until` passes, the heartbeat marks the lifecycle row expired. It
does not delete the Mem0 memory and does not cancel pending proactive actions;
those are separate lifecycles.

## Proactive Actions

The first supported action kind is `notify`, which sends a Telegram message.
Actions are claimed with a short lease so a process restart cannot leave them
blocked forever. Transient notification failures are retried with bounded
backoff. Invalid action definitions and unsupported action kinds become
permanent errors.

## Tool

The model-facing `remember_working_memory` tool creates this state. It requires:

- `content`
- `active_until`

Optional fields:

- `event_at`
- `reminder_at`
- `reminder_message`
- `silent`

If `reminder_at` is set, `reminder_message` is required. The tool accepts ISO
8601 timestamps and stores epoch milliseconds in SQLite.

## Startup

`src/hooks.server.ts` starts the proactive heartbeat beside the scheduler and
Telegram bridge. It does not deploy or run outside the app process.
