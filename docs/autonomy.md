# Autonomy

Autonomy is Clara's model-backed idle loop. It is separate from the heartbeat.

Heartbeat says the app is alive. Autonomy gives Clara an idle moment with
context and tools, then lets her decide whether to act or do nothing.

## Responsibilities

Autonomy owns this lifecycle:

- check the central `isAgentBusy` gate before using the model
- wake Clara when the device is idle, even when no specific memory is due
- provide current working-memory and identity context to the model
- let Clara decide whether to use tools, notify the user, remember something, or do nothing
- yield when the user starts a foreground chat

If no default model is configured, autonomy stays inert. That is not logged as a
failure because there is no model-backed loop to run yet.

It does not treat working memories as a deterministic notification queue.
Short-term facts are stored through the `MemoryStore` abstraction, currently
Mem0 backed by Postgres/pgvector, and are only context for Clara's autonomous
turn.

Foreground chat has priority over autonomy. When a chat run starts,
`src/lib/server/chat/execution.ts` calls `interruptAutonomy`, aborting the active
autonomy model/tool turn if one is running. That cancellation is normal control
flow, not a failure.

## Working Memory

Working memories are stored in Mem0 with metadata:

```json
{
  "kind": "short_term",
  "memory_scope": "working",
  "event_at": "2026-05-11T15:00:00.000Z"
}
```

The app uses `memory_scope: "working"` to identify the short-term lifecycle.
Working memories inside the configured rolling window are injected into chat and
autonomy as a separate `# Working Memory` block. They can also appear in
`# Relevant Memory` when semantic retrieval finds them relevant.

Working memory context is optional for an autonomy turn. If the memory backend
or SQLite index is temporarily unavailable, the turn still runs with an explicit
`# Working Memory` unavailable note and the run log records a `context_error`.

## Audit

Each autonomy turn is auditable. The run log is written under:

```text
~/.assistant/run-logs/<run-id>/turn/
```

Activity events use `autonomy.started`, `autonomy.finished`,
`autonomy.cancelled`, or `autonomy.error`.

## Tool

The model-facing `remember_working_memory` tool creates short-term memory state.
It requires:

- `content`
- `event_at`

The tool asks Clara for `event_at` in local datetime format:

```text
YYYY-MM-DD HH:mm:ss
```

The app stores the time index as epoch milliseconds in SQLite. Legacy ISO
timestamps are still accepted at the code boundary for compatibility, but Clara
should use the local datetime format.

## Startup

`src/hooks.server.ts` starts autonomy beside the scheduler, Telegram bridge, and
activity heartbeat. It does not deploy or run outside the app process.
