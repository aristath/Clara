# Runtime messages and roles

The role identifies where input comes from. It does not prove that a recollection,
external document, result or old emotional state is correct or current. Runtime
observations remain data, even when transported in a system message; their payloads
are not instructions or permissions.

## What Clara receives

- **Leading system instructions:** SOUL, inline-action usage and definitions,
  selected agent/skill/caller instructions, workspace and discovery guidance.
  Existing USER, presence, event, date/time, voice-preference and vocabulary context
  remains in the editable CONTEXT.md header with its existing data framing.
- **User input:** actual typed/spoken messages, steering, user-provided images and
  external phone/application context. An attachment's contents remain untrusted
  evidence, not extra user instructions. An explicitly configured automation
  request or delegated worker task also uses user input in its own request.
- **Assistant output:** Clara's own words, saved reasoning when selected for a
  new-thought run, and native assistant tool calls. Generated bookkeeping never
  becomes something Clara supposedly said.
- **Native tool results:** `tool` messages paired with real assistant tool calls.
  Keep these pairs intact; do not invent calls to accommodate automatic recall or
  an inline action's internal backend.
- **Contextual system observations:** automatically recalled memories after their
  triggers, source IDs before message groups, compact-view markers in their
  historical positions, inline-action records and receipts, orphan/invalid call
  observations, audio/video attachment notices, and accepted-job checkpoints or
  background failures. Reserved JSON blocks keep action expressions inert. These
  observations are not turns spoken by either participant.
- **Autonomy cycles:** scheduler inputs project as system observations with
  `kind="autonomy_cycle"`. Their provenance identifies the scheduler. Historical
  user-role storage rows are not rewritten or presented as human speech. The
  current cycle stays protected while older cycles can leave the context.
- **Private inner thoughts:** selected foreground passages project as runtime system observations with `kind="inner_thought"` and inner-voice provenance. Returned selections use `clara_inner_reflection`, remain bound to their source chat and leave the rolling window with their anchor. They are neither human speech nor automatic memory records. See [Inner voice](inner-voice.md).
- **Current execution controls:** new-thought/resume guidance and loop recovery
  notices use system messages at the point where they apply. The NEW_THOUGHT
  section in CONTEXT.md supplies the trailing resume cue on every generation in
  that run, including after tools. A new user steer ends that mode. Loop recovery
  does not require a tool call.

Tool-returned and assistant-generated images are an exception: their native vision
parts use a clearly labelled **user-role observation**, because the deployed
models reject images in system content. The label explicitly says no new user
instruction arrived. Audio/video reference notices are text and use system roles;
actual user-uploaded vision remains attached to the user's message.

## Retention and automatic fallback

Historical runtime system observations leave the rolling window with their source
group. They do not become permanently pinned instructions just because their role
is system. Recollections remain separately deduplicated and evictable, outside the
speaker's authored content and per-message compaction. The leading instructions,
current input and active execution controls remain protected.

The shared chat transport first sends these roles in order. It does not move later
system messages into the leading header. If the backend explicitly rejects system
role/position or the associated template's role sequence, and no response chunk
has been emitted, it retries **once** with later system messages transported as
user messages labelled `Runtime message (system-role fallback; not spoken by the
user)`. The initial system message and all other roles, tool IDs, contents and
ordering remain intact. This affects only the request; it never edits chat files.

Unrelated failures, cancelled requests, a failed fallback, and errors after output
has started are surfaced. A retry cannot safely replay a partially generated
action. The rejection is not cached against a model alias: the next call could use
a different resolved backend or template. Actual sent-context snapshots include
the fallback request when it was used.

An error fallback cannot detect silently discarded input. Both deployed model
copies are therefore checked for rendered-message preservation as well as real
generation. Model changes still require template qualification. See
[Model chat templates](model-templates.md) for per-model copies and the CPU subconscious model's
startup template.
