# Autonomy

Autonomy is Clara's model-backed idle loop. It is separate from the heartbeat.

Heartbeat says the app is alive. Autonomy gives Clara an idle moment with
context and tools, then lets her decide whether to act or do nothing.

There are two autonomy lanes:

- `generic`: quiet self-directed moments for curiosity, reflection, creativity,
  memory, or the display surface.
- `user`: user-relevant moments for pending reminders and commitments.

Each lane uses durable conversation history rather than an isolated prompt per
tick. There is exactly one global `generic` autonomy session in Clara's reserved
global store and one `user` autonomy session in each user's store. A scheduled
tick appends a normal user message to that session and starts the same
persistent chat path used by the web and phone clients. Clara therefore receives
the prior turns, tool calls, and tool results in their original serial order.

The sessions are marked as internal metadata and excluded from ordinary chat
lists, memory review, phone transcript sync, completion
notifications, and chat-run history. That visibility boundary does not create a
second execution system. Internal autonomy turns remain eligible for chat search
and embeddings within their owning user store; generic autonomy is in the
reserved Clara store, rather than an ordinary user's transcript store.

## HEARTBEAT.md

Before a generic autonomy turn, Clara ensures that `~/.clara/HEARTBEAT.md`
exists. A missing file is seeded with Clara's default generic-autonomy guidance;
an existing file is never overwritten, even when empty. It is available as
`@/HEARTBEAT.md` in Clara Files. Non-empty content is injected into the current
system message for every `generic` autonomy turn under an explicit
recurring-instructions heading, so edits take effect on the next turn without
being copied into the stored transcript.

`HEARTBEAT.md` is not injected into foreground chat or the `user` autonomy lane.
Empty content adds nothing to the prompt. The file is limited to 32 KiB so it
cannot accidentally consume the model context. Generic autonomy has no separate
behavioral system prompt; its editable recurring guidance lives here.

System context is rebuilt on every turn. Generic autonomy receives `SOUL` and
`HEARTBEAT.md`, but no user's `USER` identity. User autonomy receives `SOUL`,
the relevant user's `USER`, and its code-owned reminder/notification constraint,
but not `HEARTBEAT.md`. Current time, event context, memory seeds, and recent
notifications remain turn input rather than permanent system policy.

The Automation settings tab provides a Markdown editor for this file. Saving
settings preserves the file's exact formatting, and changes apply to the next
generic autonomy turn.

This model-facing file is separate from the process-liveness heartbeat described
in [Heartbeat](heartbeat.md).

## Responsibilities

Autonomy owns this lifecycle:

- check the central `isAgentBusy` gate before using the model
- wake Clara when the device is idle according to each lane's settings
- provide lane-appropriate context to the model
- append the scheduled prompt to the lane's durable chat session
- start an ordinary persistent chat turn and wait for it to finish

If no default model is configured, autonomy stays inert. That is not logged as a
failure because there is no model-backed loop to run yet.

Generic autonomy does not treat memories as a deterministic notification queue.
Saved memories use the unified Markdown memory system and can supply context
for an autonomous turn; saving one does not schedule a notification.

User autonomy does not call the model when there is no user-relevant context.
At the moment that context comes from the nearest past and upcoming events within
two weeks. A failure in one user's turn does not prevent the remaining user
profiles from running.

Once scheduled, the turn is an ordinary chat run: it uses the normal chat tool
permissions, 100-iteration limit, tool/result persistence, steering semantics,
cancellation, completion budgeting, model context-window discovery, activity
events, run records, and rolling context. There is no autonomy
runner, autonomy tool loop, or autonomy-specific run state.

## Events And Memory

Calendar entries and recurring schedules live in the event store. Tasks live
in todos; facts and dated personal accounts can live in memory. Choose by the
intended use, not merely by whether the text contains a date. Chat and user autonomy receive matching
occurrences as a separate `# Events` block: up to 10 past and 10 upcoming
occurrences, bounded to two weeks in either direction.

The unified [memory tools](memory.md) retrieve and maintain saved facts and
accounts, including date-filtered personal history. Use event tools for calendar
occurrences and recurring schedules, todo tools for tasks, and automation tools
when a scheduled action or notification is needed. A memory write alone does
not set a reminder.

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

Generic and user timer arrivals are queued and coalesced while another autonomy
turn is active instead of being silently discarded.

## Logs

Each turn writes the same chat run record and chat activity events as a normal
conversation. The scheduler additionally emits `autonomy.started`,
`autonomy.finished`, or `autonomy.error`, with `kind: "generic"` or `kind:
"user"` in the event payload.

## Tool

The model-facing `memory_record` tool creates ordinary memories with
`action: "create"` and a record containing `title` and `body`. It waits for the
completed write and does not automatically deduplicate. Use `memory_query` to
retrieve candidates and `memory_record` to read selected complete records.

For calendar entries and schedules, Clara should use the event tools:
`event_item_add`, `event_item_change`, `event_item_remove`, `event_item_show`,
and `event_query`.

## Startup

[src/server/startup.ts](../src/server/startup.ts) starts autonomy beside
automation supervision, the soul job, tool jobs, and activity heartbeat.
It does not deploy or run outside the app process.
