# Clara's inner voice

Clara has foreground conversations and private thinking. These can run concurrently,
with separate contexts. This is one Clara using two model routes; it does not copy an
entire foreground conversation into another model or require a checklist of work.

## Putting a thought aside

In a foreground conversation, Clara can discover the tool with
`tools_list({"group":"inner-voice"})`, then call:

```javascript
inner_thought_start({
  content:
    "I keep returning to the idea of making something imperfect on purpose. I want to explore why that appeals to me.",
})
```

Only that selected, self-contained passage starts a new private conversation under
Clara's account. Its content stays in the tool call rather than the visible reply.
Clara can continue the foreground conversation. Success means the private thought
was saved for reflection; it does not mean reflection has finished. The result
reports `status: "pending"` and the private session ID. Do not repeat a successful
call just to check it.

The runtime records the source account, chat, message and accepted action. Clara
never has to supply or guess those identifiers. Retrying the same accepted action
reuses its private session. Separate actions create separate sessions.

The private session begins when the inner model becomes available. Self-directed
rest does not postpone it. It receives SOUL, the permitted capabilities, selected
thought and relevant recalled memories, but no user's USER document and no full
source transcript. `inner_thought_source()` can retrieve the originating response
and at most two preceding messages from that bound conversation if needed. It
cannot select another account or conversation. Ordinary chat search remains scoped
to the current account.

## Thinking and returning

At normal generation end, the controller starts another fresh assistant generation
using the same private history. It does not invent another user message, reopen an
old answer as an alternative, or append a new agenda each cycle. Normal tool jobs,
receipts, continuations, recall and compaction use the ordinary chat implementation.

Clara can end this session in either of two ways:

```javascript
inner_thought_return({
  content:
    "The attraction seems to be permission to discover something, rather than needing to know the result before I begin.",
})
```

This durably makes only the selected passage available to the exact source chat at
its next model generation, then archives the private session. It does not post a
visible reply, notify the user, or start foreground inference. The passage arrives
as Clara's own runtime inner reflection, not user speech or a new instruction.

```text
inner_thought_terminate({})
```

This archives without returning anything. No explanation, insight or conclusion is
required. Neither action deletes the private transcript. Saved memories remain
separate: Clara can use Songya’s `save_memory` when she chooses, selecting
`user:"clara"` for her own experiences. Saving from a private session does not
make the memory private to that session.

Generated creative media and their generation prompts are also visible in the
primary profile's [media library](media-library.md), labelled **Clara · subconscious**.
The original assets remain Clara-owned. Her private thinking transcript, uploaded
references and unrelated internal files are not included. Both private-context
templates explain this distinction to her.

Thought-specific sessions cannot use `autonomy_rest`. They continue until returned or
terminated. If the source is deleted, archived, or reverted/edited so its originating
action is gone, the private session archives without delivering elsewhere. Reverting
past a delivered contribution's anchor also removes it from subsequent context.

Contributions live in source chat metadata, outside participant messages. They are
projected into model requests beside their delivery anchor and do not become input
to per-message compaction. The private conversation itself is the work record;
there is no second growing transport transcript. Archived private conversations
remain searchable/readable through Clara's existing chat tools in her own account.

## Self-directed time

The existing generic autonomy lane is the independent self-directed inner stream.
It uses the same inner model and may run while foreground conversation is active.
Its autonomy CONTEXT template, subconscious topics, choice of 0–480 minutes of
rest, fallback interval and rotation after more than five actual hours of rest
remain in place. No earlier
private work, SOUL, guidance, presence or memories are reset by this feature.

The user-reminder autonomy lane retains its foreground idle gate and model route.
Independent private thoughts do not require either autonomy lane to be enabled.

## Permissions and settings

Settings → Automation → **Inner voice model** selects the router alias/model;
the default is `subconcious`. The subconscious model connection uses the saved LLM address and API key. The foreground model selection
is independent. One inner inference request runs at a time. Foreground subconscious model work,
including message compaction, takes priority over queued inner requests at the next
request boundary; active inference is not cancelled for scheduling.

Settings → Tools has two separate permission columns:

- **Inner thoughts** for the private thought-specific sessions.
- **Self-directed time** for the generic autonomy stream.

Tool overrides control availability in each profile. Blocked names are omitted
from capability listings, discovery results and native schemas. Guessing a denied
name still fails at execution. Media dependencies also require permission.

Defaults permit reading/listing files, memory operations and research. General file
writes and shell execution are blocked in both inner profiles. Identity editing
is restricted to self-directed time and still uses reviewed proposals. Speech/breathing are blocked in both. Image/video generation,
creating a chat and notifications are blocked for thought-specific sessions;
self-directed time retains image creation and its existing outward-sharing options.
Only thought sessions can return/terminate. Only normal chat can start a thought.

Delegated workers and loops inherit the originating inner profile. Playbooks also
inherit it, including nested and durable tool calls after restart. General script
playbooks cannot provide shell access. The caller-owned image and video workflows remain editable, including their scripts. Their actual
tool calls and private image render operations enforce the originating profile's
permissions. Other arbitrary script playbooks remain unavailable to inner sessions.
Declarative playbook tool and shell steps remain subject to the inner tool policy.

## Recovery and guidance

The embedded Go conversations owner owns private-thought lifecycle decisions,
source validation, contribution receipts, and continuation bookkeeping. Core
retains timers, live streaming content, model execution, permissions and context
presentation. Both use the existing conversation files and shared storage;
there is no separate thought service or transport log.

Recoverable writes remain pending until storage is repaired. Replayed creation,
resume and return operations reconcile their existing effects. A temporarily
unavailable source is preserved for retry; a removed originating action in healthy
storage still archives the private session. If a reflection was already delivered,
recovery completes its private archive without delivering it again.

Private conversations and lifecycle state are durable. Go Core owns admission,
model/chat launch and automatic continuation. Restarting Core resumes the original
accepted run and retained model/tool results before starting a fresh generation.
The separate native execution lifetime keeps an accepted stream alive while Core
is replaced. New thoughts wait behind the master switch; already accepted work
keeps its identity and recovery. The [runtime handoff](go-thinking-runtime-handoff.md)
records qualification and release status.
Three consecutive execution failures, or repeated identical/empty generations,
technically pause a session without archiving/deleting it. This is a fault guard,
not a usefulness quota. During self-directed time, `inner_thought_sessions()` lists
active/paused thoughts; `inner_thought_sessions({"session_id":"ID"})` resumes a
paused one if its source still exists. Normal conversation length is bounded by
ordinary context management, not a new fixed lifetime or character budget.

Each private session selects `CONTEXT_SUBCONSCIOUS.md`; self-directed time selects `CONTEXT_SUBCONSCIOUS_AUTONOMY.md`. Both have independent shared-root overrides and retain SOUL, available native tools and discovery, date, presence/weather, events and applicable agent/skill guidance. They load their own conversation notes and the latest shared TODO reminders. Foreground history and private notes are not copied across sessions. See [context templates](context.md).

Thought-specific guidance lives in `data/INNER_THOUGHT.md`, overridable by
`~/.clara/INNER_THOUGHT.md`. Its explicit `{{INNER_THOUGHT}}` placeholder places it in the private template, not copied
into every message. It explains the elements, automatic continuation, memory scope,
source retrieval and freedom to end without an answer. This feature does not edit
SOUL or the guidance in the autonomy CONTEXT template and topics.

On first startup, the three new JSON recipes are added without overwriting existing
files. An installation marker preserves later edits or deliberate deletions. All
recipes retain the existing validation, defaults, receipts and revision workflow.

Context capacity ceilings, per-message compaction and recall limits/thresholds/timeouts use shared device settings, just as foreground chats do. The selected model’s advertised capacity still bounds its context. Private conversations and memory access retain their existing ownership.
