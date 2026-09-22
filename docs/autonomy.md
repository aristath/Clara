# Autonomy

Autonomy is Clara's model-backed idle loop. It is separate from the heartbeat.

Heartbeat says the app is alive. Autonomy gives Clara an idle moment with
context and tools, then lets her decide whether to act or do nothing.

There are two autonomy lanes:

- `generic`: quiet self-directed moments for curiosity, reflection, creativity,
  memory, or the display surface.
- `user`: user-relevant moments for pending reminders and commitments.

## HEARTBEAT.md

Before a generic autonomy turn, Clara ensures that `~/.clara/HEARTBEAT.md`
exists. A missing file is seeded with Clara's default generic-autonomy guidance;
an existing file is never overwritten, even when empty. It is available as
`@/HEARTBEAT.md` in Clara Files. Non-empty content is injected into each
`generic` autonomy prompt under an explicit recurring-instructions heading, so
edits take effect on the next generic autonomy turn.

`HEARTBEAT.md` is not injected into foreground chat or the `user` autonomy lane.
Empty content adds nothing to the prompt. The file is limited to 32 KiB so it
cannot accidentally consume the model context. Generic autonomy has no separate
behavioral system prompt; its editable recurring guidance lives here.

This model-facing file is separate from the process-liveness heartbeat described
in [Heartbeat](heartbeat.md).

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
At the moment that context comes from the nearest past and upcoming events within
two weeks.

Foreground chat has priority over autonomy. When a chat run starts,
`src/lib/server/chat/execution.ts` calls `interruptAutonomy`, aborting the active
autonomy model/tool turn if one is running. That cancellation is normal control
flow, not a failure.

## Events And Memory

Reminders, logs, birthdays, medication schedules, and other time-based records
live in the local event store. Chat and user autonomy receive matching
occurrences as a separate `# Events` block: up to 10 past and 10 upcoming
occurrences, bounded to two weeks in either direction.

Mem0 remains the semantic memory backend. Memories can appear in `# Relevant
Memory` when semantic retrieval finds them relevant, but memory tools are not the
path for reminders, dated logs, recurring schedules, or date-range questions.

Memory context is optional for generic autonomy. User autonomy skips the model
unless it has user-relevant event context.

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

The settings UI exposes these controls in the Automation tab.

Autonomy tool permissions use the single `autonomy` permission profile.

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

For time-based facts, Clara should use the event tools instead:
`event_item_add`, `event_item_change`, `event_item_remove`, `event_item_show`,
and `event_query`.

## Startup

`src/hooks.server.ts` starts autonomy beside the scheduler and activity heartbeat.
It does not deploy or run outside the app process.
