# Heartbeat

The heartbeat is Clara's device-local loop for time-sensitive work.
It is separate from the activity heartbeat used by observability and LEDs.

## Responsibilities

The heartbeat owns only the idle pulse lifecycle:

- check the central `isAgentBusy` gate before using the model
- wake Clara when the device is idle, even when no specific memory is due
- provide current working-memory context to the model
- let Clara decide whether to use tools, notify the user, remember something, or do nothing

It does not own semantic memory and it does not treat working memories as a
deterministic notification queue. Short-term facts are stored through the
`MemoryStore` abstraction, currently Mem0 backed by Postgres/pgvector, and are
only context for Clara's heartbeat turn.

## Storage

```text
mem0
  semantic content:
    "John has a project planning meeting on 2030-01-15 at 15:00 UTC."

~/.assistant/app.sqlite
  working_memories:
    memory_id, user_id, status, event_at
```

`working_memories` is the time index for short-term memories. The content lives
in Mem0. Chat context includes active working memories whose `event_at` falls
inside the configured rolling window.

## Working Memory

Working memories are stored in Mem0 with metadata:

```json
{
  "kind": "short_term",
  "memory_scope": "working",
  "event_at": "2030-01-15T15:00:00.000Z"
}
```

The app uses `memory_scope: "working"` to identify the short-term lifecycle.
Working memories inside the configured rolling window are injected into chat as
a separate `# Working Memory` block. They can also appear in `# Relevant Memory`
when semantic retrieval finds them relevant.

When Clara is idle, the heartbeat starts a model turn with the current working
memory context and the normal built-in/MCP tools. A notification happens only if
Clara chooses to call `notify_user`.

Each heartbeat turn is auditable. The run log is written under
`~/.assistant/run-logs/<run-id>/pulse/`, and activity events use
`heartbeat.started`, `heartbeat.finished`, or `heartbeat.error`.

## Tool

The model-facing `remember_working_memory` tool creates this state. It requires:

- `content`
- `event_at`

The tool accepts ISO 8601 timestamps and stores epoch milliseconds in SQLite.

## Startup

`src/hooks.server.ts` starts the heartbeat beside the scheduler and
Telegram bridge. It does not deploy or run outside the app process.
