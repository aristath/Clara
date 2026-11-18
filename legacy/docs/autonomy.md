# Autonomy

The generic autonomy lane is Clara's self-directed inner stream. It is separate from the heartbeat and waits for a quiet period after normal chats before starting a cycle. The default is ten minutes, editable in Automation settings. See [Inner voice](inner-voice.md) for directed private thought sessions, which do not share this idle requirement.

Heartbeat says the app is alive. Autonomy gives Clara self-directed time with
context and tools to explore, learn, create and grow.

There are two autonomy lanes:

- `generic`: self-directed exploration, curiosity, reflection, creativity,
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
within their owning user store; generic autonomy is in the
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
subconscious topic files are independent and are not cleared by rotation.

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

At the start of a topic's next cycle, conversations at least three days old are
archived and replaced with an empty conversation. The interval is configured by
`autonomy.topicArchiveDays` in `data/runtime.json` and is measured from the current
conversation's creation time. Rotation preserves the searchable transcript, topic
file, saved memories and wake schedule; it does not interrupt a running cycle or
carry a summary or conversation note into the fresh chat. General autonomy keeps
its separate long-rest rotation; user-reminder chats do not rotate by age.

Normal compaction still applies. Each topic has an independent persisted schedule and can choose
its next rest with `autonomy_rest`. New topics are due immediately;
subsequent turns wait at least the configured generic autonomy interval; longer rest
choices extend it. Topic turns share the existing serial autonomy scheduler and inner-model execution.
Disabling generic autonomy also disables topic turns.

Creating, updating or deleting through the tool reloads the scheduler. External
file changes are found between cycles and within a minute while the scheduler is
idle. Editing keeps the same conversation and does not override its chosen rest. Deleting the file stops
future topic turns; a turn already running can finish. Its conversation remains
searchable as ordinary private history. Recreating the same filename resumes its
schedule and current conversation, subject to the age-based rotation. The general autonomy and user-reminder sessions continue
independently of these topics.

## Autonomy context

System context is rebuilt on every model request using
`CONTEXT_SUBCONSCIOUS_AUTONOMY.md`, overridable by the same filename under
`~/.clara/`. This template contains the shared self-directed guidance. A named
subconscious topic adds its current Markdown file as a separate section.

Generic autonomy receives the main profile's subconscious SOUL without any
user's USER document. User autonomy receives the relevant user's SOUL and USER,
and its reminder/notification constraint. Generic wake input contains the current
time, an invitation to explore and the autonomy timing state. User autonomy additionally receives
relevant events and recent notifications as turn input rather than permanent
system policy.

The autonomy transcript is saved internal context and is not automatically sent
to the user. Authorized chat tools and system administration can access it; the
guidance must not promise that nobody else can read it. Clara can deliberately
share an opening message through `create_chat` without sharing the transcript.

The process-liveness signal described in [Heartbeat](heartbeat.md) is independent
of autonomy guidance and does not invoke the model.

## Responsibilities

Autonomy owns this lifecycle:

- check the central `isAgentBusy` gate for the user-reminder lane
- wait for the configured quiet period before starting a self-directed cycle
- provide lane-appropriate context to the model
- append the scheduled prompt to the lane's durable chat session
- start an ordinary persistent chat turn and wait for it to finish

If no model route is configured, autonomy stays inert. The generic lane uses `innerVoiceModel` (default `subconcious`), while the user-reminder lane uses the foreground model. That is not logged as a
failure because there is no model-backed loop to run yet.

Generic autonomy does not sample memories or replay sent notifications at wake-up.
Clara can retrieve saved memories through the Songya MCP tools;
normal contextual recall remains available. Saving a memory does not schedule
a notification.

User autonomy does not call the model when there is no user-relevant context.
At wake-up, that context comes from upcoming events within two weeks. A failure in one user's turn does not prevent the remaining user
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

The [Songya memory tools](memory.md) retrieve and maintain saved facts and
accounts, including date-filtered personal history. Use event tools for calendar
occurrences and recurring schedules, todo tools for tasks, and automation tools
when a scheduled action or notification is needed. A memory write alone does
not set a reminder.

Generic autonomy retains memory access without selecting a memory as an agenda
for each wake. User autonomy skips the model unless it has user-relevant event
context.

The existing Go conversations owner implements durable schedules, rest transitions,
due ordering and fairness, session selection/rotation, and topic file operations.
Go Core owns the application timers, active-profile discovery, native busy
observations, ordinary chat launch, completion and recovery. Settings and topic
changes wake that owner directly. Filesystem mechanics use the shared storage
package. Paths and persisted formats are unchanged. See the
[runtime handoff](go-thinking-runtime-handoff.md) for qualification and release status.

Unavailable or damaged storage defers the affected scope; it does not authorize
replacement state. Healthy scopes continue. Native-worker reconnection reconciles
accepted transitions and topic publications before retrying their effects.

## Settings

Device settings include per-lane autonomy controls:

```json
{
  "autonomy": {
    "generic": { "enabled": true, "intervalMs": 7200000, "minIdleMs": 600000 },
    "user": { "enabled": true, "intervalMs": 7200000, "minIdleMs": 60000 }
  }
}
```

The settings UI exposes these controls in the Automation tab. Generic autonomy's
**Wait after normal chats** applies to both general and topic cycles. The clock
starts after the last normal chat turn finishes, including a cancelled or failed
turn; any new normal chat activity resets the wait. Normal chats across profiles
count. Private reflections, topic turns and directed inner thoughts do not reset
that clock. An active normal chat blocks a new scheduled cycle even if its opening
message is older than the quiet period. An already-running request is allowed to
finish.

These intervals are minimum delays after a completed cycle, defaulting to 120 minutes.
Each existing autonomy session has its own durable schedule. Cycles run sequentially, with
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

The autonomy CONTEXT template and individual topics can describe when I want to
start conversations. Simply writing a response in my internal autonomy session
does not send a message to the user.

## Choosing my next rest

During an autonomous cycle, I can discover the tool with
`tools_list({"group":"autonomy"})`, then call:

```javascript
autonomy_rest({})
autonomy_rest({ minutes: 0 })
autonomy_rest({ minutes: 30 })
autonomy_rest({ minutes: 480 })
```

Omitting minutes requests **5 minutes**. The configured minimum interval still
applies to shorter choices, including `0` and `30`. `480` requests eight hours.
Finite numeric values outside 0–480 are clamped to the nearest bound. Missing
or unusable values use 5. Fractional minutes are allowed.

The rest clock starts **after this entire cycle finishes**, including tool work
and any result continuations. It does not start when I call the tool. Success
confirms that my choice was saved; it does not mean I have finished working,
started resting, or already have an exact wake time. The result reports the
requested minutes. An exact deadline is calculated and saved at completion.
I finish my current work rather than calling again to verify the saved choice.

The last successfully saved choice in the cycle wins. It applies to the next
wake only. If I make no choice in the next cycle, that session's configured lane
minimum interval applies again. The autonomy prompt states that minimum, the previous
rest, and the previous wake deadline. A rest request never changes the settings default.

Scope is automatic: a request in my generic session affects only my generic
autonomy; a request in a user's autonomy affects only that user's session. I do
not supply IDs or lane names. The tool is available only in an unarchived autonomy
session owned by the current profile and requires its current active scheduled
cycle. Foreground chats, thought-specific sessions and delegated workers cannot
change autonomy cadence. User messages, calendar deadlines, and scheduled
automations remain responsive while autonomy rests.

Developer notes: Go Core's `thinking_runtime.go` owns the serial autonomy timer.
The conversations package stores one atomic record at
`~/.clara/users/<owner>/autonomy/<kind>.json`, or a topic-specific record. It
records the current cycle and idempotent rest requests, then replaces them with
its completion time and next deadline. Core observes ordinary chat and job
recovery; it does not replay accepted actions or create another recovery store. Interrupted or
failed cycles retain saved rest choices and become schedulable only once their
normal recovery work has settled. Without a reliable finish timestamp, recovery
uses the time it observes the abandoned cycle as finished.

## Logs

Each turn writes the same chat run record and chat activity events as a normal
conversation. The scheduler additionally emits `autonomy.started`,
`autonomy.finished`, or `autonomy.error`, with `kind: "generic"` or `kind:
"user"` in the event payload.

## Tool

Autonomy uses the active Songya MCP tools for deliberate long-term memory writes
and retrieval. Automatic recall uses the current profile’s and Clara’s memories.
See [memory](memory.md).

For calendar entries and schedules, Clara should use the event tools:
`event_item_add`, `event_item_change`, `event_item_remove`, `event_item_show`,
and `event_query`.

## Startup

[Go Core application startup](../packages/core/application.go) starts native
autonomy, private-thought and follow-up timers beside automation, calendar and
playbook supervision. Quiescence stops new timer admissions and lets accepted
work settle; Core replacement detaches observers while the native execution
lifetime retains accepted model/tool handles. Node starts no duplicate timer.
