# Clara context template

Three Markdown files own the context instructions and current-state layout for their respective modes:

- `data/CONTEXT.md`: foreground conversations, user-reminder autonomy, and the existing tool/playbook renderer.
- `data/CONTEXT_SUBCONSCIOUS.md`: individual private thought sessions, started through `inner_thought_start`.
- `data/CONTEXT_SUBCONSCIOUS_AUTONOMY.md`: Clara's self-directed private time.

The matching filename under `~/.clara/` replaces that entire shipped template for that mode. Templates are independent: a foreground override is never inherited by private thinking. They share one renderer and the same placeholder registry and data providers. Editing a template changes wording and selection, not permissions or account ownership. SOUL, USER, agents, skills, subconscious topics remain in their authoritative stores.

Both private templates identify Clara's subconscious before SOUL, then explain
how the shared identity applies inwardly: her inner voice shares her identity, memories and relationships, while
the private session is not a conversation with John. The thought-session template
identifies its opening input as her own thought from the foreground; the autonomy
template identifies a wake as her own time rather than a user request. Transcript
roles do not make those runtime inputs statements from John. Private writing does
not itself deliver a reply to him. These role instructions leave SOUL and her
own-time instructions unchanged. Existing overrides must receive the corresponding
wording change too; updating a shipped default does not replace an override.

Call `read_doc({"path":"context.md"})` for this guide. To inspect the current
override, use `read_file({"path":"@/CONTEXT.md"})`. A missing file means the shipped
default is selected. Use Files or available filesystem tools to edit it; ordinary
tool permissions still apply. The Files editor can open the shared root `@/`.

The template controls image guidance and catalogue placement through
`{{IMAGE_AVAILABLE}}`, `{{IMAGE_STYLE_PRESETS}}`, `{{IMAGE_CONTENT_PRESETS}}` and
`{{IMAGE_SCENE_PRESETS}}`. Models, preset IDs, descriptions and defaults come from
the effective editable image playbook JSON. No catalogue is appended automatically;
omitting these placeholders removes that data. Headings and instructions belong
in the template. Empty categories can be hidden with conditional sections.

Image data is supplied only when generation or editing is permitted. Visibility follows the shared exposed/discoverable setting. Shared presets appear once; raw
adapters, keywords and weight metadata stay out of the context. Catalogue data
counts toward the normal request budget. Descriptions are never silently shortened. See [images](images.md#tools-and-selection).

## Token budgets

Production context selection uses the selected model's tokenizer through the
inference router. Complete candidate prompts include the selected chat template,
tools, reasoning controls and materialized media. History is removed only when
the measured prompt exceeds the input allowance; source/tool groups stay intact,
and omitted memories retain explicit omission records. The final normalized
outgoing request is counted again before setting its response allowance.

The context capacity, response reserve and explicit headroom remain allocation
policies. Byte/word estimates and per-media constants do not decide whether a
production request fits. A transient tokenizer outage retries without substituting
an estimate. Budgeting may start the selected backend; standalone token-count
inspection retains its read-only behavior.

## Message timestamps

Context selection, budgeting, recalled-memory projection, and deterministic
compaction run in [the Go context package](../packages/chat-context/README.md).
Go Core gathers dynamic values, renders editable templates, reads source-bound
Songya recollections and working memory, and materializes media before tokenizer selection through
its existing owners. The execution host supplies current model/tool facts and
retained provider callbacks. Chat files, settings, context inspection and
model-facing behavior keep their existing formats and interfaces.

Each stored user or Clara message is preceded in model context by a runtime
`message_source` observation. Its `created_at` is the saved message creation time
as an ISO UTC timestamp to whole seconds, for example `2026-10-30T06:15:00Z`. It is separate from
the speaker's words and remains the same when the message is replayed or compacted.
Autonomy and private-thinking inputs retain their timestamps and runtime origin.
An assistant timestamp describes when its transcript row was created, not when
streaming finished. Messages submitted during a response use their own saved time;
a newly split assistant row uses its own creation time too.

The leading context has no automatic current-time clock. A message timestamp is
historical provenance, not a claim about the current time. Ephemeral messages
without a saved timestamp do not receive an invented one. Timestamp annotations
are request-only. Chat archive timestamps also use whole-second precision; message
IDs, authored content and compaction text remain unchanged.

## Editing and restoring

On the host, from the application checkout, first check whether an override
already exists. Read and preserve an existing override before replacing it.
To start from the shipped default when no override exists:

```bash
mkdir -p ~/.clara
cp -n data/CONTEXT.md ~/.clara/CONTEXT.md
```

Clara can create the same override through the shell tool. Discover it with
`tools_list({"group":"shell"})`, then call `run_shell`:

```json
{
  "command": "cp -n \"$CLARA_APP_ROOT/data/CONTEXT.md\" \"$CLARA_DATA_DIR/CONTEXT.md\""
}
```

Core supplies both paths to the shell. This command preserves an existing override.
Check the receipt, then read `read_file({"path":"@/CONTEXT.md"})` before editing it.

Edit the appropriate `~/.clara/CONTEXT*.md` with a text editor or Files. Keep the final
`{{CHAT_MESSAGES}}` marker. No Core restart is needed: the next model generation,
including a tool continuation, reads the active file again. A request already in
flight keeps the snapshot it started with.

Keep presence instructions in the header and put `{{ROOM}}` inside `{{#RUNTIME_CONTEXT}}`. Moving that section within the file changes its order among the trailing state fields; it does not move the data back before history. To change how
Clara should interpret recalled memories, edit the recollection instructions;
the associated memory text itself stays in the conversation projection.

To restore the default, preserve your draft and move the override aside:

```bash
mv ~/.clara/CONTEXT.md ~/.clara/CONTEXT.md.saved
```

Use the exact filename for the mode you are editing. Each absent override selects its own shipped default; malformed or unreadable overrides stop assembly instead of falling back. All three shipped templates are included in `build/data/` for packaged builds. The chat context inspector records the selected file path and hash, including private streams within their existing account boundaries.

## Syntax and errors

`{{NAME}}` inserts a supported value literally. Substitution is one pass: a
`{{NAME}}` inside SOUL, a memory, a tool result or another inserted value is never
expanded again. Dollar signs have no replacement semantics. There are no
expressions, loops, file includes, filters or code execution.

For literal placeholder syntax in your instructions, write `{{!NAME}}`; the model
receives `{{NAME}}`. This also permits examples of names that are not registered.
Names are uppercase and exact; spaces inside delimiters are not accepted.

Optional sections keep session-specific wording in this same file:

```markdown
{{#USER}}

# USER — user context

{{USER}}
{{/USER}}

{{^USER}}
No USER document is included in this request.
{{/USER}}

{{CHAT_MESSAGES}}
```

`#NAME` includes its section when that value is nonempty/true/nonzero. `^NAME`
includes it when empty/false/zero. `/NAME` closes it. Sections may nest, must close
in order, and cannot contain the conversation boundary. These are presence tests
on registered values, not expressions. All sections are validated, including
inactive ones. Do not wrap the live template in a Markdown code fence: fences
are ordinary model-facing prose, not template escapes.

The single `{{CHAT_MESSAGES}}` must be outside sections and be the last
non-whitespace content. Everything before it, except positive `RUNTIME_CONTEXT` and `NEW_THOUGHT` sections, becomes one leading system message;
conversation messages follow as structured API messages. It does not print the
chat or convert media and native tools to Markdown.

An unknown placeholder, malformed section, duplicate/missing/misplaced boundary,
invalid delimiters or unreadable override stops assembly with a path and an
actionable error (syntax errors also include a line). An invalid override never
silently falls back to the default and is never sent unresolved to the model.
Correct it or move it aside. A missing override alone selects the default.

## Inspecting a request

Open **Inspect Clara’s context** in the chat. The last sent request shows the
actual normalized API body and its captured template kind, absolute path and
SHA-256 hash. These identify the version used, even after the file changes.
Current preview assembles with the current file without generating a reply or
initiating memory searches. Older captured requests may have no provenance;
Clara does not reconstruct it by guessing from today's file. Tool/playbook calls
use the same template renderer, but do not become chat-inspector snapshots.

The current profile, its session ownership, tool permissions and memory scope
continue to select the data. Generic autonomy receives its shared subconscious SOUL but no USER document. A named subconscious topic also receives its current
Markdown file as a separate system-context section, independent of template overrides.
That section is refreshed on every model call and participates in the normal token budget.
User autonomy receives that user's identity and
its specific instructions. Workers retain their owner, selected agent, workspace
and extra instructions. Workers inheriting `inner_thought` or `inner_autonomy`
permissions also inherit that private template and SOUL composition. Their input
is projected as a `private_branch` runtime observation rather than human speech.
They retain agent/skill instructions, but not the parent's source-return,
termination or rest controls. Tool/playbook prompts have `IS_CHAT=false`: the shipped
template gives them no SOUL, USER, events or presence.

## Placeholder reference

The template and live providers are read for each next model call, including
continuations and previews. Agent/skill content, caller instructions, run settings
and workspace retain their run-setup snapshot; edits to those selected definitions
apply on the next new run. Each provider is collected once per assembly. Data providers keep
their existing availability behavior; a provider failure does not invent data.
The complete registry is checked against these headings by the template tests.

### `{{IS_CHAT}}`

Boolean: true for chat, autonomy and worker conversations; false for tool/playbook prompts. Use as a section guard. A direct insertion prints `true` or `false`.

### `{{PRIVATE_WORKER}}`

Boolean: true for delegated workers inheriting either private thinking permission
profile; false for root private sessions, foreground workers and tool/playbook
prompts. Use it to describe delegation and guard parent-only lifecycle guidance.
It does not grant tools or change the worker's owner, agent or return mechanism.

### `{{NEW_THOUGHT}}`

Boolean: true throughout a run started with the New thought button, including
native-tool continuations. A real user steer ends that mode.
The positive `{{#NEW_THOUGHT}}...{{/NEW_THOUGHT}}` section is rendered separately
as a trailing system message immediately before each generation, after the
selected history and results. It stays out of the leading header, chat archive
and SOUL. Its wording remains editable here. The control participates in the
context budget and is rebuilt once per request, never accumulated in history.
An inverse `{{^NEW_THOUGHT}}` section remains ordinary conditional header prose.
The flag does not select a topic or create a goal.

### `{{FOLLOW_UP}}`

Boolean: true only while `NEW_THOUGHT` is active for a server-scheduled conversational
follow-up. It identifies a continuation Clara requested herself, with no new user
message. Use it inside `{{#NEW_THOUGHT}}` for editable trailing system guidance.
The normal New thought button keeps its own wording through `{{^FOLLOW_UP}}`.
A user steer ends both controls. This flag does not schedule work or grant permission.

### `{{RUNTIME_CONTEXT}}`

An ordinary availability flag, currently true. It does not create a message or move text. Use an explicit `{{#MESSAGE_RUNTIME}}...{{/MESSAGE_RUNTIME}}` block at the desired position for a separate runtime system message. Its contents, labels and observation wrappers are authored in CONTEXT. Runtime state is rebuilt for each generation and is not accumulated in the archive.

### `{{SPEECH_AVAILABLE}}`

True when speech generation is permitted in this request's tool profile. Wrap
speech-specific guidance in this section so private inner sessions are not told to
use a capability they cannot access.

### `{{TOOLS_ENABLED}}`

Boolean: true for chats and tool-enabled tool/playbook calls; false for data-only tool/playbook prompts. A guard controls discovery/speech instructions. Actual schemas and execution permissions remain enforced outside Markdown.

### `{{SOUL}}`

Current profile-appropriate SOUL Markdown body, composed from the ordered modules for this context, without a generated heading. Normal chats and user-reminder autonomy select `chat`; private thoughts and their workers select `subconscious`; independent self-directed time and its workers select `autonomy`. See [SOUL modules](soul-modules.md). Empty for missing/blank identity and all tool/playbook calls. Private contexts select only the independent -SUBCONSCIOUS.md module collection, including their own CORE; foreground modules are never substituted for a missing private module.

### `{{USER}}`

Current USER Markdown body without a heading. Empty for missing/blank identity, both private modes (including private workers) and tool/playbook calls. It never supplies another profile's USER document.

### `{{SOUND_CATALOG}}`

Compact JSON array of the current user's enabled sound presets, with only `name`,
`description` and `loop`. The shipped foreground template lets Clara select a preset and call
`play_sfx` with its name in `sequence`, without a catalogue tool call. It contains no sequences, private components or recording
filenames. It is empty when no presets are enabled, `play_sfx` is unavailable or denied,
tools are disabled, or for tool/playbook prompts. It is read once per model request
without scanning or decoding the audio inventory. Existing request frames keep
their snapshot; saved name/description/availability changes appear on the next
request. A catalog read failure omits this optional context and logs a warning.

Custom `CONTEXT.md` files can insert `{{SOUND_CATALOG}}` inside a matching
`{{#SOUND_CATALOG}}...{{/SOUND_CATALOG}}` section. This metadata grants no
additional execution permissions.

### `{{IMAGE_AVAILABLE}}`

True when an image model is available and an image tool is permitted. Use this
section guard for the image instructions without showing internal model choices.

### `{{IMAGE_MODELS}}`

Available image model rows: `ID | name`. Empty when image tools are unavailable.

### `{{IMAGE_DEFAULT_MODEL}}`

Configured default model ID, when available.

### `{{IMAGE_DEFAULT_PRESETS}}`

Default model's preset selections as JSON, including configured strength overrides.
An empty selection is `[]`; an unspecified default is empty text.

### `{{IMAGE_STYLE_PRESETS}}`

Style preset rows: `ID | description`. A third column lists compatible model IDs
when the preset is restricted. Shared presets appear once across models.

### `{{IMAGE_CONTENT_PRESETS}}`

Content preset rows in the same format. Contains presets only, never raw adapters.

### `{{IMAGE_SCENE_PRESETS}}`

Scene preset rows in the same format. These can combine style and content.

### `{{WORKSPACE}}`

Absolute workspace selected for this run. Workers keep their assigned workspace. This is a path value, not filesystem permission.

### `{{SESSION_ID}}`

Current persistent chat ID, or empty without a persistent chat and in tool/playbook prompts. It identifies the conversation archive; it is not expanded into its contents.

### `{{RECENT_MESSAGES}}`

Configured full-wording compaction window as an integer. Zero means all prepared transcript messages may use compact views; use an inverted section for that case. Empty for tool/playbook prompts. It does not perform compaction itself.

### `{{AGENT_INSTRUCTIONS}}`

The selected agent's resolved Markdown instructions, including its existing instruction overlays. Empty when no agent is selected and for tool/playbook prompts. Selection stays fixed for this run.

### `{{ADDITIONAL_INSTRUCTIONS}}`

Explicit caller-supplied worker instructions or tool/playbook system prompt. Empty if none. These are authoritative caller instructions, not instructions extracted from tool results or chat text.

### `{{SKILL_NAME}}`

Name of the explicitly selected or resolved slash-command skill. Empty without one and for tool/playbook prompts.

### `{{SKILL}}`

Selected skill's Markdown content, without the generated Skill heading. Empty without one and for tool/playbook prompts. The skill remains in its existing store.

### `{{USER_AUTONOMY}}`

Boolean: true only for a user-specific autonomy conversation. False/empty elsewhere. The shipped optional section preserves that mode's reminder and notification guidance.

### `{{INNER_THOUGHT}}`

Thought-session guidance from `@/INNER_THOUGHT.md` or the shipped default. Available only in a bound private thought conversation. The subconscious template places it explicitly; it is not silently appended to additional instructions. The existing guidance file and its voice are preserved.

### `{{TODOS}}`

Ordinary chats receive up to ten overdue reminders or reminders due within the next 24 hours, ordered by due time. Each line contains only ID, title and due date. Undated and later TODOs remain available through tools. An unreadable date retains its concise reminder for inspection. Private modes retain the latest ten incomplete, unarchived shared TODOs, with descriptions, ordered by creation time and ID descending. Reloaded each generation; completed/archived items disappear. Denied sessions receive no TODO data. Unreadable storage produces an availability notice rather than an empty list. This is reminder context, not a new instruction, mandatory agenda or an exhaustive task list. Stored TODOs are unchanged.

### `{{TODOS_AVAILABLE}}`

True for chat modes permitted to receive shared TODO context, even with an empty
list. False in tool/playbook prompts or when TODO query access is denied. Use this
for stable TODO guidance; keep conditions on `TODOS` inside `RUNTIME_CONTEXT`.
It does not grant tool permissions.

### `{{EVENTS_AVAILABLE}}`

True for chat modes, which already receive automatic calendar context. False for
tool/playbook prompts. It is independent of whether the current calendar query
returns events, and does not grant permission to calendar tools.

### `{{WORKING_MEMORY_AVAILABLE}}`

True when this request has a conversation scope or explicitly supplied note and
conversation-note reading is permitted. False without such context or when reading
is denied. It remains true for an empty note, including in scoped tool/playbook
requests. Use this for the note's interpretation instructions, with `WORKING_MEMORY`
inside `RUNTIME_CONTEXT`. It does not grant read or write permissions.

### `{{VOICE_PREFERENCES}}`

JSON object with this chat's effective listening preferences, or empty without a stored session and for tool/playbook prompts. It does not impose speech generation or restore retired TTS toggles.

### `{{SONGYA_MEMORY}}`

True when tools are enabled, to include Songya’s memory guidance.

### `{{MEMORY_ENABLED}}`

Boolean automatic-recall master switch for chats; empty/false in tool/playbook prompts. It guards the recollection explanation, not memory-tool access. Actual recall controls remain in Settings → Memory.

### `{{EVENTS}}`

Ordinary chats receive up to ten ongoing or upcoming occurrences in the next 24 hours, with event identities, titles and timing. Descriptions, sync metadata and past events are omitted from this routine projection; full details remain available through tools. Private modes and explicit event-context queries retain past/upcoming occurrence sections within 14 days on either side of now, at most ten each, with descriptions and metadata. No common Events heading is included. Empty if no occurrences or a tool/playbook call; provider failures produce an availability notice and are logged.

### `{{ROOM}}`

Ordinary chats receive the five latest presence entries, plus optional cached outside weather. Private modes retain the current profile's configured recent unique presence entries. A configured zero still disables presence context. Entries use saved ISO UTC timestamps to whole seconds, which remain stable as time passes. Contains data/status lines without the common presence instructions. Empty for tool/playbook calls. Empty/disabled/unavailable presence has explicit status lines; missing weather is omitted.

### `{{DISCOVERY_TOOL_NAMES}}`

JSON array of advertised discovery entry points, derived from the actual discovery definitions: currently `["tools_list"]`. Empty/disabled exposure gives `[]`. It never enumerates operational tools, inserts their schemas or grants permission. This replaces the removed full-inventory placeholder; update custom templates to this name.

### `{{OMITTED_MESSAGES}}`

Integer count of source context entries omitted for this request, including initial selection and earlier selection in the same run. The same template/provider snapshot is re-rendered with the final count until the budget stabilizes. It is not a permanent history-deletion count.

### `{{PLAYBOOK_ID}}`

Active playbook identity in a tool/playbook prompt; empty otherwise. It does not select a playbook or execute one.

### `{{PLAYBOOK_CWD}}`

Resolved working directory for that active playbook; empty without one. File access and path expansion continue to enforce their existing rules.

### `{{WORKING_MEMORY}}`

JSON object for the current conversation working note in chats, private thinking, and tool/playbook calls. It
contains `content`, plus `truncated:true` and `continuation_offset` when bounded
by the existing result budget. The note reloads before each generation, including tool continuations, and follows the current account and conversation; parent notes are never copied into child private sessions. An accessible session without a note gives
`{"content":""}`; no accessible session gives an empty value. It is empty in requests without an accessible conversation. Its interpretation instructions stay in the header; its current value is placed in
a `RUNTIME_CONTEXT` section. This is separate from automatic long-term recollections.

### `{{CHAT_MESSAGES}}`

Inserts selected structured transcript messages at this position, including their tool calls/results and attached media. The marker need not be last; omitting it omits the transcript from the outgoing prompt. Recollections, reflections and recovery observations have separate explicit insertion points.

## Responsibilities outside this file

The template assembles instructions; it does not change canonical messages,
compaction or ranking. Automatic recollections use the explicit `{{RECALLED_MEMORIES}}` insertion point rather than being attached to selected messages
and are deduplicated there. At the API boundary they use marked runtime-data
blocks in separate system-role runtime observations at the declared insertion points. Source identities remain bound to their original records; they do not override the file's layout. A recognized template rejection triggers one request-only fallback of later system messages to explicitly labelled user-role runtime observations. They are not authored turns or new user requests. Message source identities, compaction annotations and tool results use the same reserved runtime-data boundary; native call/result pairs remain adjacent. Tool schemas and reserved
execution controls remain structured API fields. Native call/result pairing,
media projections, rolling selection and token budgets retain their own logic.

Protocol-specific runtime observations (job receipts, checkpoints, steering and
recovery events), loop/rate-limit handling and clean-request retries remain
in their existing request/transport paths. They are task/runtime state rather
than a second base system prompt. SOUL/USER/agent/skill/topic contents and
playbook-authored prompts remain editable in their existing stores. The template
controls where those authoritative documents appear, not their ownership.

See [chat](chat.md), [compaction](chat-compaction.md), [memory](memory.md),
[presence](presence.md), [identity](identity.md),
[agents](agents.md), [autonomy](autonomy.md) and [LLM strings](llm-strings.md).

See [Runtime messages](runtime-messages.md) for role choices, fallback boundaries,
vision exceptions, and context-window retention.

Older attachments that cannot be read are omitted as whole sources from the current
model view, with an omission observation and a recovery diagnostic. Their stored
messages remain unchanged and the next assembly retries them. Protected current
requests and thoughts retain actionable media errors. Available candidates are
still measured with the selected model tokenizer; unavailable media never receives
a guessed token cost.

## Explicit request layout

The CONTEXT file owns message order, model-facing instructions and generated observation formats. Ordinary conditional sections render in place; names such as `RUNTIME_CONTEXT`, `WORKING_MEMORY_AVAILABLE`, `OMITTED_MESSAGES` and `NEW_THOUGHT` do not move their contents.

`{{CHAT_MESSAGES}}` inserts selected transcript messages at its actual position. It need not be last. `{{RECALLED_MEMORIES}}`, `{{INNER_REFLECTIONS}}` and `{{RECOVERY_OBSERVATIONS}}` insert their respective data only where declared. Omitting an insertion point suppresses that category from the outgoing prompt without deleting its canonical source.

Explicit `{{#MESSAGE_NOTE}}`, `{{#MESSAGE_RUNTIME}}` and `{{#MESSAGE_CONTINUATION}}` blocks create named system messages in file order. The shipped order keeps instructions, recalled memories and the note before history, then private reflections, recovery observations, current runtime state and any continuation instruction. Editing the file changes that order; code does not restore it.

`{{#FORMAT_MESSAGE_SOURCE}}`, `{{#FORMAT_RECOLLECTION}}`, `{{#FORMAT_INNER_REFLECTION}}`, `{{#FORMAT_RECOVERY}}`, `{{#FORMAT_RUNTIME_OBSERVATION}}` and the attachment/guard `FORMAT_*` blocks are reusable format definitions, not additional top-level prompt text. `{{DATA}}` is escaped/serialized observation data, never recursively interpreted as a template. Removing a format removes its generated wording; source data remains stored. Guard detection and recovery still run, but their notices come only from the applicable format definition.

`{{MCP_GUIDES}}` contains the current permitted directly exposed servers' supplied guides. They are not also appended to tool descriptions. `{{TOOL_SCHEMAS}}` supplies the visible schemas; the file chooses their placement and call instructions. `{{AUTONOMY_TOPIC}}` and `{{RECALL_STATUS}}` expose topic/status data without appending instructions outside the template.

CONTEXT requests set `chat_template_kwargs.clara_context_authoritative=true`. Model-format templates must preserve the assembled message order and serialize protocol tokens, media and tool calls without injecting their own reasoning instructions, tool documentation, or merged/reordered system messages. Model templates used by other one-shot callers retain their independent formatting contract. The active Qwen templates support this explicit mode.

Permissions, account boundaries, canonical data reads, recent-history budgets and provider response limits remain runtime policies. They cannot grant additional authority through a template. Complete final-layout prompts are measured during selection, including all declared generated messages.

### `{{RECALLED_MEMORIES}}`

Structured recalled memories insertion point. No data in this category is injected when the marker is omitted.

### `{{INNER_REFLECTIONS}}`

Structured inner reflections insertion point. No data in this category is injected when the marker is omitted.

### `{{RECOVERY_OBSERVATIONS}}`

Structured recovery observations insertion point. No data in this category is injected when the marker is omitted.

### `{{MCP_GUIDES}}`

Supplied guidance for permitted directly exposed MCP servers.

### `{{AUTONOMY_TOPIC}}`

The current named autonomy topic content.

### `{{RECALL_STATUS}}`

Current recall availability/status data.

### `{{DATA}}`

Source data for a reusable FORMAT definition; never interpreted recursively as template instructions.

### `{{FORMAT_MESSAGE_SOURCE}}`

Reusable message source format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_RECOLLECTION}}`

Reusable recollection format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_INNER_REFLECTION}}`

Reusable inner reflection format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_IMAGE_OBSERVATION}}`

Reusable image observation format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_RECOVERY}}`

Reusable recovery format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_EXTERNAL_CONTEXT}}`

Reusable external context format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_ATTACHED_IMAGES}}`

Reusable attached images format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_SPEECH_INPUT}}`

Reusable speech input format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_UNAVAILABLE_ASSET}}`

Reusable unavailable asset format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_INSPECT_IMAGE}}`

Reusable inspect image format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_IMAGE_PLACEHOLDER}}`

Reusable image placeholder format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_IMAGE_NOTE_ITEM}}`

Reusable image note item format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{MESSAGE_RUNTIME}}`

Explicit runtime system-message block, emitted at its position in the file when its rendered body is nonempty.

### `{{MESSAGE_NOTE}}`

Explicit note system-message block, emitted at its position in the file when its rendered body is nonempty.

### `{{MESSAGE_CONTINUATION}}`

Explicit continuation system-message block, emitted at its position in the file when its rendered body is nonempty.

### `{{FORMAT_PRE_TURN_GUARD}}`

Reusable pre turn guard format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_POST_TURN_GUARD}}`

Reusable post turn guard format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{FORMAT_MISSING_RESPONSE}}`

Reusable missing response format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{REASONING_HIGH}}`

Whether the current configured reasoning effort is high or xhigh.

### `{{REASONING_LOW}}`

Whether the current configured reasoning effort is low.

### `{{TOOL_SCHEMAS}}`

Visible tool schemas as newline-separated JSON objects. The model formatter does not insert a second copy for authoritative requests.

### `{{FORMAT_RUNTIME_OBSERVATION}}`

Reusable runtime observation format definition. Its body renders only at the corresponding data observation; `{{DATA}}` supplies source data.

### `{{JSON}}`

An explicit `{{#JSON}}...{{/JSON}}` block encodes its rendered contents as one JSON string, escaping angle brackets and ampersands. It allows the file to define observation wrappers without source text breaking out of them. It does not move content or create a message.

### `{{AUTONOMY_TOPIC_NAME}}`

The current selected autonomy topic's name. It is data only; a heading appears only where authored in the file.
