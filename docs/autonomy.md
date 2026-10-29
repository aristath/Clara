# Autonomy

The generic autonomy lane is Clara's self-directed inner stream. It is separate from the heartbeat and can run while foreground conversations are active. See [Inner voice](inner-voice.md) for private thought-specific sessions and permissions.

Heartbeat says the app is alive. Autonomy gives Clara an idle moment with
context and tools, then lets her decide whether to act or do nothing.

There are two autonomy lanes:

- `generic`: quiet self-directed moments for curiosity, reflection, creativity,
  memory, or the display surface.
- `user`: user-relevant moments for pending reminders and commitments.

Each lane uses durable conversation history rather than an isolated prompt per
tick. The generic lane has a general autonomy conversation and a separate
conversation for each subconscious topic in Clara's reserved global store.
There is one `user` autonomy session in each user's store. A scheduled
tick appends a normal user message to that session and starts the same
persistent chat path used by the web UI and Android wrapper. Clara therefore receives
the prior turns, tool calls, and tool results in their original serial order.

The sessions are marked as internal metadata and excluded from ordinary chat
lists, memory review, completion
notifications, and chat-run history. That visibility boundary does not create a
second execution system. Internal autonomy turns remain eligible for chat search
and embeddings within their owning user store; generic autonomy is in the
reserved Clara store, rather than an ordinary user's transcript store.

When general autonomy wakes after **more than five hours of actual rest**, its
previous conversation is archived and a new, empty conversation begins. Rest is
measured from completion of the whole previous cycle, including tool work and
result continuations, to the next cycle's start. A shorter rest, including exactly
five hours, keeps the same conversation. A delayed wake can therefore qualify
even when the originally chosen rest was shorter. No known completion time means
no automatic rotation. Topic and user-reminder conversations do not rotate on this rule.

Archives keep their original conversation IDs, messages and memory associations
and remain hidden from ordinary chat lists. Clara can deliberately revisit them
with `search_previous_chats` and `read_chat_messages` in her own account. A new
conversation receives none of the previous transcript, conversation notes, tool
checkpoints or a mandatory handover summary. Saved memories, SOUL, presence and
`HEARTBEAT.md` are independent and are not cleared by rotation.

## Subconscious topics

Clara can create ongoing interests as plain Markdown files under
`~/.clara/subconscious-topics/`. Discover `subconscious-topics` and call
`subconscious_topics` with `action: list`, `read`, `create`, `update`, or `delete`.
Names are filenames such as `garden.md`; content is complete Markdown with no
required template or frontmatter. An empty directory schedules no topic turns.
No topics are created automatically.

Each file identifies its own hidden, persistent conversation in Clara's global
store. These conversations share the normal autonomy SOUL, memory access and tool
permissions. The file's current content is appended to that topic's system context
on every model request, including continuations and custom context templates.
Other topics, general autonomy and foreground conversations do not receive it.
The file holds the current intention; the ordinary transcript holds the exploration.

Topic conversations survive long rests and normal restarts. Normal compaction
still applies. Each topic has an independent persisted schedule and can choose
its next rest with the usual `<rest>` action. New topics are due immediately;
subsequent turns use their chosen rest or the generic autonomy fallback. Topic
turns share the existing serial autonomy scheduler and inner-model execution.
Disabling generic autonomy also disables topic turns.

Creating, updating or deleting through the tool reloads the scheduler. External
file changes are found between cycles and within a minute while the scheduler is
idle. Editing keeps the same conversation and does not override its chosen rest. Deleting the file stops
future topic turns; a turn already running can finish. Its conversation remains
searchable as ordinary private history. Recreating the same filename resumes that
thread and its schedule. The general autonomy and user-reminder sessions continue
independently of these topics.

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
but not `HEARTBEAT.md`. Generic wake input contains the current time and autonomy
cadence, without random memory samples or previously sent notifications. User
autonomy additionally receives relevant events and recent notifications as turn
input rather than permanent system policy.

The Automation settings tab provides a Markdown editor for this file. Saving
settings preserves the file's exact formatting, and changes apply to the next
generic autonomy turn. The default instructions explain how and when to
choose a rest, including immediate follow-ups and longer quiet periods. Edit that
guidance here alongside Clara's other recurring intentions. Existing files are
preserved; adding the guidance to an existing installation is a normal edit to
this same file.

The default guidance leaves reflection, exploration and rest open to Clara. A wake
does not require a task or a useful outcome, and an interest can begin with someone
else's idea. There is no quota for activity, memories or growth, and no preferred
rest interval. Finishing a thread does not require the longest rest. These are
editable instructions, not scheduler rules: the full 0–480 minute range, fallback
settings, saved rest choices and ordinary scheduling remain unchanged.

The autonomy transcript is saved internal context and is not automatically sent
to the user. Authorized chat tools and system administration can access it; the
guidance must not promise that nobody else can read it. Clara can deliberately
share an opening message through `create_chat` without sharing the transcript.

This model-facing file is separate from the process-liveness heartbeat described
in [Heartbeat](heartbeat.md).

## Responsibilities

Autonomy owns this lifecycle:

- check the central `isAgentBusy` gate for the user-reminder lane
- wake the self-directed inner stream independently of foreground activity
- provide lane-appropriate context to the model
- append the scheduled prompt to the lane's durable chat session
- start an ordinary persistent chat turn and wait for it to finish

If no model route is configured, autonomy stays inert. The generic lane uses `innerVoiceModel` (default `subconcious`), while the user-reminder lane uses the foreground model. That is not logged as a
failure because there is no model-backed loop to run yet.

Generic autonomy does not sample memories or replay sent notifications at wake-up.
Clara can retrieve saved memories through the unified Markdown memory tools;
normal contextual recall remains available. Saving a memory does not schedule
a notification.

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

Generic autonomy retains memory access without selecting a memory as an agenda
for each wake. User autonomy skips the model unless it has user-relevant event
context.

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

These intervals are fallback delays after a completed cycle. Each existing
autonomy session has its own durable schedule. Cycles run sequentially, with
foreground work taking priority; a due wake stays due while foreground work
blocks it. Restarts preserve the remaining rest, and an overdue wake runs once
when eligible. Missed timer ticks are not replayed.

## Starting a conversation with my human

When I find something I want to share, have a question, or want to invite a
conversation, I can discover and call `create_chat`. It need not be urgent:

```json
{
  "title": "An idea I wanted to share",
  "message": "I came across something that reminded me of our discussion. What do you think?"
}
```

This creates a normal visible conversation with my supplied message as the first
assistant message. The user can reply there normally in the web UI. Do not also call `notify_user` for the same opening. A completed receipt confirms that the chat was saved, not that it was read.

The recipient is automatic: generic autonomy uses the configured default user
(`server.defaultUserId` in [runtime settings](../data/runtime.json)); a user's autonomy or
foreground chat uses that same user. I do not supply IDs. The result identifies
the recipient and saved chat. Only my opening message is shared; my
private autonomy history stays in its own session. No second model run starts
until the user replies. Each new call starts a separate chat; I do not repeat a
successful call to check delivery. Recovery of the same runtime invocation reuses
the saved chat instead of creating duplicates.

The editable `HEARTBEAT.md` prompt can describe when I want to start conversations.
The supplied default includes this guidance; existing custom files are preserved.
Simply writing a response in my internal autonomy session does not send a message
to the user.

## Choosing my next rest

During an autonomous cycle, I can write one of these in my response:

```html
<rest />
<rest minutes="0" />
<rest minutes="30" />
<rest minutes="480" />
```

`<rest/>` means **5 minutes**. `0` continues immediately after this cycle
finishes, when foreground work permits. `30` rests half an hour; `480` rests
eight hours. Numeric values outside 0–480 are clamped to the nearest bound.
Missing or unusable values use 5. Fractional minutes are allowed.

The rest clock starts **after this entire cycle finishes**, including tool work
and any result continuations. It does not start when I write the element.
`<rest> ✓` confirms that my choice was saved; it does not mean I have finished
working, started resting, or already have an exact wake time. The receipt reports
the effective minutes. An exact deadline is calculated and saved at completion.
The receipt does not force another model generation just to acknowledge rest.

The last successfully saved choice in the cycle wins. It applies to the next
wake only. If I make no choice in the next cycle, that session's configured lane
delay applies again. The autonomy prompt states that fallback, the previous rest,
and the previous wake deadline. A rest request never changes the settings default.

Scope is automatic: a request in my generic session affects only my generic
autonomy; a request in a user's autonomy affects only that user's session. I do
not supply IDs or lane names. Foreground chats and worker sessions cannot change
autonomy cadence. User messages, calendar deadlines, and scheduled automations
remain responsive while autonomy rests.

The backing tool is `autonomy_rest({"minutes":30})`; emitting the shortcode is
the usual path. Its recipe is my editable `@/shortcodes/rest.json`, outside Core.
The supplied definition is [data/shortcodes/rest.json](../data/shortcodes/rest.json).
Normal shortcode quoting, code-example protection, permissions, recovery, and
receipts apply; see [Shortcodes](shortcodes.md).

Developer notes: `autonomy/scheduler.ts` uses one one-shot timer for the existing
serialized autonomy lane. `autonomy/schedule.ts` stores one atomic record at
`~/.clara/users/<owner>/autonomy/<kind>.json`. It records the current cycle and
idempotent rest requests, then replaces them with its completion time and next
deadline. `autonomy/cycle-work.ts` observes ordinary chat and job recovery; it
does not replay actions or implement a second recovery system. Interrupted or
failed cycles retain saved rest choices and become schedulable only once their
normal recovery work has settled. Without a reliable finish timestamp, recovery
uses the time it observes the abandoned cycle as finished.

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
