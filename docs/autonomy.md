# Autonomy

Autonomy is Clara's model-backed idle loop. It is separate from the heartbeat.

Heartbeat says the app is alive. Autonomy gives Clara an idle moment with
context and tools, then lets her decide whether to act or do nothing.

There are two autonomy lanes:

- `generic`: quiet self-directed moments for curiosity, reflection, creativity,
  memory, or the display surface.
- `user`: user-relevant moments for pending reminders and commitments.

## Responsibilities

Autonomy owns this lifecycle:

- check the central `isAgentBusy` gate before using the model
- wake Clara when the device is idle according to each lane's settings
- provide lane-appropriate context to the model
- let Clara decide whether to use tools, notify the user, remember something, or do nothing
- yield when the user starts a foreground chat

If no default model is configured, autonomy stays inert. That is not logged as a
failure because there is no model-backed loop to run yet.

Generic autonomy does not treat memories as a deterministic notification queue.
Short-term facts are stored through the `MemoryStore` abstraction, currently
Mem0 backed by Postgres/pgvector, and are only context for Clara's autonomous
turn.

User autonomy does not call the model when there is no user-relevant context.
At the moment that context comes from active working memories.

Foreground chat has priority over autonomy. When a chat run starts,
`src/lib/server/chat/execution.ts` calls `interruptAutonomy`, aborting the active
autonomy model/tool turn if one is running. That cancellation is normal control
flow, not a failure.

## Memory

Time-relevant memories are indexed in SQLite as epoch milliseconds and mirrored
to Mem0 with metadata for semantic retrieval/backend interop:

```json
{
  "kind": "short_term",
  "memory_scope": "working",
  "event_at": "2030-01-15T12:00:00.000Z",
  "event_at_local": "2030-01-15 15:00:00"
}
```

`event_at` is the absolute backend value; `event_at_local` is the app's
assistant-facing local datetime. The app uses `memory_scope: "working"` to
identify the short-term lifecycle.
Memories inside the configured rolling window are injected into chat and
autonomy as a separate `# Memory` block. Memories can also appear in `# Relevant
Memory` when semantic retrieval finds them relevant.

Memory context is optional for generic autonomy. If the memory backend or SQLite
index is temporarily unavailable, the generic turn still runs with an explicit
`# Memory` unavailable note. User autonomy skips the model unless it has active
user-relevant context.

## Settings

Device settings include per-lane autonomy controls:

```json
{
  "autonomy": {
    "generic": { "enabled": true, "intervalMs": 1800000, "minIdleMs": 600000 },
    "user": { "enabled": true, "intervalMs": 300000, "minIdleMs": 60000 }
  }
}
```

The settings UI exposes these controls beside the post-run hook.

Tool permissions are also split:

- `generic_autonomy`
- `user_autonomy`

## Logs

Each autonomy turn writes a run log under:

```text
~/.clara/run-logs/<run-id>/turn/
```

Activity events use `autonomy.started`, `autonomy.finished`,
`autonomy.cancelled`, or `autonomy.error`, with `kind: "generic"` or
`kind: "user"` in the event payload.

## Tool

The model-facing `remember_memory` tool stores memory. It requires:

- `content`

When the memory is time-relevant,
Clara should include `event_at` in local datetime format:

```text
YYYY-MM-DD HH:mm:ss
```

The app stores the memory time index as epoch milliseconds in SQLite. Legacy ISO
timestamps are still accepted at the code boundary for compatibility, but Clara
should use the local datetime format.

## Startup

`src/hooks.server.ts` starts autonomy beside the scheduler, Telegram bridge, and
activity heartbeat. It does not deploy or run outside the app process.
