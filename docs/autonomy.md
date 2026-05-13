# Autonomy

Autonomy is Clara's model-backed idle loop. It is separate from the heartbeat.

Heartbeat says the app is alive. Autonomy gives Clara an idle moment with
context and tools, then lets her decide whether to act or do nothing.

## Responsibilities

Autonomy owns this lifecycle:

- check the central `isAgentBusy` gate before using the model
- wake Clara when the device is idle, even when no specific memory is due
- provide memory and identity context to the model
- let Clara decide whether to use tools, notify the user, remember something, or do nothing
- yield when the user starts a foreground chat

If no default model is configured, autonomy stays inert. That is not logged as a
failure because there is no model-backed loop to run yet.

It does not treat memories as a deterministic notification queue.
Short-term facts are stored through the `MemoryStore` abstraction, currently
Mem0 backed by Postgres/pgvector, and are only context for Clara's autonomous
turn.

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
  "event_at": "2026-05-11T12:00:00.000Z",
  "event_at_local": "2026-05-11 15:00:00"
}
```

`event_at` is the absolute backend value; `event_at_local` is the app's
assistant-facing local datetime. The app uses `memory_scope: "working"` to
identify the short-term lifecycle.
Memories inside the configured rolling window are injected into chat and
autonomy as a separate `# Memory` block. They can also appear in
`# Relevant Memory` when semantic retrieval finds them relevant.

Memory context is optional for an autonomy turn. If the memory backend
or SQLite index is temporarily unavailable, the turn still runs with an explicit
`# Memory` unavailable note and the run log records a `context_error`.

## Audit

Each autonomy turn is auditable. The run log is written under:

```text
~/.clara/run-logs/<run-id>/turn/
```

Activity events use `autonomy.started`, `autonomy.finished`,
`autonomy.cancelled`, or `autonomy.error`.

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
