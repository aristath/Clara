# Chat system

Model requests, streaming transport, cancellation and response interpretation run in [the Go response package](../packages/llm-response/README.md).
Core prepares application context, executes tools, persists chats and delivers UI events.
Model settings and chat interfaces use their existing configuration owners.

Base context wording and ordering use the [context template](context.md), with a shared optional `@/CONTEXT.md` override.
The Go conversation package owns durable chat-run lifecycle and restart recovery.
Go Core composes native live-run objects, stream replay and event delivery.
The native conversation/job owner coordinates tool admission, resource leases,
cancellation and settlement; retained execution keeps physical handles and
accepted outcomes across Core replacement.
Chat owns sessions, durable multipart messages, assistant runs, tool continuations,
rolling context, and replay. The web and Android clients use shared content and
stream contracts. The HTTP API offers structured and plain-text stream formats.

## Conversation privacy

The [Go conversations owner](../packages/conversations/README.md#sessions-messages-and-privacy)
creates and verifies existing scrypt password records, changes privacy metadata,
masks locked names, and checks inherited worker locks. Password verifiers and unrelated
conversation metadata retain their existing format. Private parents also protect
their worker histories; missing parents, ownership mismatches and cycles remain
locked. Public summaries retain their own direct-session visibility rules.

Unlock grants live in the native owner and remain scoped to the user and
execution host. Go-only replacement retains them; replacing the execution host
clears them. Failed writes retain prepared
changes for recovery without granting access or overwriting newer privacy edits.

## Thinking and action groups

The transcript groups consecutive thinking and standalone actions into a collapsed
**Thinking** disclosure, including continuations stored as separate assistant
messages. Visible prose, media, and user messages separate the groups. Tool receipts
between authored paragraphs remain in place. Expanding a group
shows its ordered thinking and actions, with original payload inspection, history actions
and reactions still tied to their source messages. Stored history is unchanged.

During foreground work the summary names the current action, or shows **Thinking…**,
and pulses while processing. Background actions remain marked as processing until
their outcome arrives. Completed or stopped work does not pulse. Groups stay
collapsed initially, including during streaming, and a reader's expansion choice
survives updates. Reduced-motion preferences disable the pulse.

## Regenerating a looping response

A detected output loop aborts that generation and retries from the same clean model
request. No recovery instruction or failed output is added to the retry context.
Loop retries continue until generation succeeds, the run is stopped, queued
steering supersedes the failed attempt, or 30 retries have failed (31 attempts
including the original). Explicit sampling seeds vary on retry.
Provider errors retain their normal error handling.

Inference scheduling uses an `x-inference-priority` transport header, outside the
model prompt. Ordinary foreground conversations use `interactive`, including
voice input, tool continuations and automatic retries. Private thinking and
autonomous runs, memory processing, message compaction and title generation use
`background`. Other callers default to `normal`.

The inference-router owns the queue for the resolved physical model, so aliases
share priority and independent models can run concurrently. Running requests
finish normally; queued requests are selected in interactive, normal, background
order, FIFO within each class. Each new HTTP retry is queued again. Clara tracks
subconscious activity without maintaining a second admission queue.

Reasoning stays provisional until its thinking segment completes, including raw
`<think>` blocks in streamed text; Markdown code examples remain literal. A looping
thinking segment is discarded before publication. If already streamed prose is
later rejected, a structured `retry` event replaces it with the retained message
content. The web UI shows `↻ Retrying · attempt N` outside the transcript. Failed
text is scrubbed from saved content and replay events, and stale history fetches
cannot restore it. Reconnect cursors keep their existing event positions.

Earlier successful tool continuations, accepted work, results and attachments
survive. The prior recovery checkpoint remains intact if saving its replacement
fails. Archiving completed jobs retains their checkpoints. Missing checkpoints
recover from saved queue or transcript references after checking the complete job
set and conversation ownership, without resubmitting actions. Partial native calls
are discarded. A failed model sample never becomes a user message or memory input.
The Go conversation owner manages checkpoints, saved-result references, paging,
acknowledgements, and retention through the existing conversation and job stores.
Checkpoint views use bounded job summaries; full outputs remain with their
canonical owner. Acknowledgement records only the versions actually presented.
Missing accepted jobs or damaged records defer recovery and cleanup rather than
authorizing another execution or discarding saved work. Interrupted publications
reconcile against the saved state after worker replacement or Core restart.

## Sending, queueing, and steering

The web composer steers text-only sends into an active run. Clara receives them
at the next model-call boundary, after the current generation and blocking tools
finish. If the run is no longer accepting steering, the send falls back to the
durable [chat queue](chat-queue.md). Attachments use that queue too. Both paths
reuse an idempotent receipt on retries to avoid duplicate transcript messages.
Queued messages execute in order within a conversation; future queue entries do
not enter the current model request. Failed entries block later entries until
retried. Refresh and app restart preserve acknowledged queue work. Separate
conversations can run concurrently.

The web transcript shows sent messages immediately, then reconciles each bubble
with its saved ID using the queue's `request_id`. History loads merge with live
messages, including when opening a running conversation; late snapshots cannot
remove newer streamed content. The busy indicator and activity summary follow the
active assistant message ID, including while another user instruction is pending.
Queued sends appear in the transcript, with failures and retry controls beside
the composer.
The queue state also reports the actual active run and pending steering IDs,
including background continuations. A steer acknowledgement reports whether its
receipt still awaits delivery, so retrying an already-consumed receipt does not
show it as queued again.

Direct `POST /api/chat` accepts required `messages` plus optional `sessionId`,
`agentId`, `skillId`, `temperature`, and `maxTokens`. With a session it persists a
run; without one it is ephemeral. A direct request does not provide the queue's
receipt/idempotency contract. An already-running session returns 409.

The web transcript initially mounts only the latest 10 visible messages. At the
top, **Load more** reveals the next 10 earlier messages without moving the current
reading position. New messages roll into the visible window; switching sessions
resets it to the latest 10. This is a web rendering limit only: stored history,
model context, API responses and other clients keep their existing behavior.

`POST /api/chat/steer` accepts `sessionId`, `content`, and an optional retry-safe
`requestId`, persists the user message
immediately, and delivers it at the next active-run step boundary. The `steer`
event lists delivered IDs and the new assistant message row. Queueing a later turn
and steering the current turn are distinct operations.

## Unread replies

Archived chats in the sidebar start collapsed. Click or keyboard-activate the
**Archived chats** heading to expand or collapse the list.

Active and Archived chat lists show an unread dot for unseen, completed public
responses. Thoughts and tool activity do not create unread replies. Existing
history starts read when the feature is introduced; new output is tracked from
its canonical publication onward, including delayed media and public updates to
a completed response.

Read receipts are per profile and conversation, stored as small sections in the
canonical chat Markdown file without changing message content or order.
Each reply version is acknowledged separately through
`POST /api/sessions/:id/read` with `{messages: [{id, token}]}`. The token comes from
the message API's `read_token` field. Stale tokens cannot clear newer output, and
reading one reply does not clear other offscreen replies. Deleted messages are
removed from unread state; deleting a chat removes its receipt record.

A receipt is sent only when the completed response's end is visible in the chat
viewport, the document is visible and focused, and no modal or navigation drawer
covers it. Loading older history applies the same rule. State synchronizes through
the existing activity stream and authoritative query refreshes. Locked chats hide
unread status and reject receipts until unlocked. Read tracking never marks output
seen merely because a message fetch, background tab, or sidebar is open.

## Chat history actions

On chat pages, the systembar shows context usage, for example
**42k / 128k · 33%**. Clara measures the current prepared input after history and
recall are ready, using the loaded model's tokenizer and chat template. This
includes current instructions, recalled memories, tool definitions and retained
history (including media); it excludes unsent drafts. The measurement is cached
in the open view until its history, model or context settings change. Tap the
counter for the exact count, model and measurement time, or **Refresh count** to
include newer external instructions, memories or model configuration.

The sidebar's **Count context** action measures any unlocked chat, including
inactive and archived chats, without navigating to it, generating a reply or
marking messages read. Counting never loads or switches models. A cold model,
reserved GPU or unsupported tokenizer produces an explanation rather than zero.
Until a measurement is available, the footer retains the last model-reported
request usage (input plus output), labelled in its tooltip. That reported value
is remembered per chat in this browser; clearing a chat or changing its model
clears it. Locked chats hide the counter and reject counting requests.

The chat options menu offers **Export Markdown** and **Export PDF**. Both download
the complete saved conversation, including older messages hidden behind **Load
more**. Exports contain user messages and Clara's public responses; reasoning,
tool calls/results, activity and internal metadata are excluded. Uploaded media
and files use neutral attachment markers. Drafts and unsent queue entries are not
part of the saved transcript.

`GET /api/sessions/:id/export?format=markdown` downloads UTF-8 Markdown; `format=pdf`
downloads a PDF with bundled fonts, 16-point body text and A5 portrait pages for
phone readability. These are authenticated, non-cached downloads and use the
same profile and private-chat unlock checks as message history. Exporting does
not mark replies as read or change the saved conversation. Files are generated
on demand without an LLM, external rendering service, or saved export copy.

Click a saved message (or an expanded Thinking item) to reveal **Resend**,
**Revert**, and **Cancel**. Your own messages also offer **Edit and resend**.
Clara's thinking and responses cannot be edited. Links, playback controls and
disclosures keep their own behavior. **Resend** on your message sends it again;
on Clara's message it regenerates the whole reply from the preceding user message,
retaining that user message and its attachments. **Revert** removes the selected
message and everything after it. History actions are unavailable while a reply or
history change is in progress.

## Streaming and replay

The top bar includes **Archive chat** directly beside the other chat controls.
For an archived conversation, it becomes **Unarchive chat**. The action is
unavailable while the chat is running or another history change is in progress.

Chats retain their saved normal/subconscious model choice; existing and new chats
default to normal. Selecting a model from the model picker returns the chat to the
normal LLM.

The chat reasoning selector offers `off` alongside the configured effort levels.
The selection is saved per conversation and applies to each model request in the
next run, including requests following tool calls. `off` sends
`chat_template_kwargs: { "enable_thinking": false }` and omits `reasoning_effort`;
other levels send their configured effort label. Choosing `off` does not change
the device default or the automatic effort used by workers and playbooks. An
empty configured level list still hides the selector and omits reasoning options.

Chat responses use newline-delimited JSON with
`Content-Type: application/x-ndjson`. The web app carries chat, activity, and audio-meter
updates over one shared WebSocket per tab; see [web live updates](web-live-updates.md).
The HTTP streaming endpoints remain available for other clients.

Structured events include text, context usage, notices, paired tool calls/results,
image/audio parts, steering, and errors. `eventIndex`
provides a replay cursor. [The shared stream parser](../apps/clara-ui/src/browser/streams.js)
and [event types](../apps/clara-ui/src/browser/types.d.ts) define the full shapes.
The parser accumulates one ordered `MessageContent`; prose previews are derived
when needed rather than building a second transcript containing tool payloads.
Core exposes typed committed-event subscriptions to its native HTTP and live
WebSocket transports. HTTP serializes NDJSON; the Android wrapper uses the same
web client and authenticated streams.
See [API](api.md#chat-streams) for examples and headers.

Reconnect through `GET /api/chat` by run/session ID and `afterEventIndex`.
Persistent stream events and assistant parts survive reconnect; a browser
closing does not cancel the model. `DELETE /api/chat` explicitly stops a run.
Live activity events show reasoning and the running tool. Background delivery to
an older message emits `chat.message.updated` after saving it, so clients can
refresh that message's conversation while its current response continues. Pending
job history polling remains a fallback when activity updates are disconnected.
Tool disclosures show running, completed, failed, or background-pending state in
their headings, without needing to expand the raw arguments and results.
Startup finalizes nonempty interrupted assistant rows, removes empty ones, and
marks running records interrupted. Queue recovery recognizes terminal runs and
reuses persisted user messages rather than blindly appending or rerunning them.

## Model context and tools

[Native chat context](../packages/core/domains/chat_context.go) prepares the run's scoped resources.
[Go system context](../packages/core/domains/context_system.go) collects provider data
and renders [CONTEXT.md](context.md) for each generation, including continuations
and previews. The template owns wording and ordering for SOUL/USER, tools,
time/workspace, agent/skill instructions, voice preferences, recall guidance,
events, presence, discovery and taxonomies. The inspector captures
the normalized request with its template source path and content hash. External phone/file
content is explicitly untrusted evidence. Generic autonomy uses its separate
conversation scope while sharing the main user's SOUL and omitting USER; see
[autonomy](autonomy.md).

For persistent conversations the system context explicitly names the current
`session_id`. A separate request-only runtime observation identifies each stored message group:

```text
<clara_runtime>
{"kind":"message_source","session_id":"conversation-id","message_id":8470,"role":"user"}
</clara_runtime>
```

The following group contains the participant's words and any associated tool or media projections. These are stored record IDs, not positions or run IDs. Clara can use them with chat-reading tools without searching for already visible identities. Literal lookalikes in authored text do not acquire provenance.

[Native message projection](../packages/core/domains/context_messages.go) tags source groups after excluding archived reasoning. Planning and materialization use the same observations, and window selection budgets and evicts them with their owner. No observation is inserted between a native call and its result. Ephemeral prompts receive no fabricated source identity. Persisted steers and assistant continuations use the same convention.

Runtime observations never enter canonical message bodies, UI bubbles or saved original memory accounts. Automatic memory searches use the original visible text of each triggering message,
not its compacted or runtime-annotated projection. Recorded associations materialize
as separate internal recollection entries beside the trigger; they never enter
message content or compaction. See [memory](memory.md#automatic-recall-and-chat-search).

Every run initially exposes only `tools_list`. Its description lists the available logical groups. Listing a group loads all its permitted schemas; new group listings replace unused candidates and model-invoked tools remain visible for that run. A later run starts with discovery alone.
Execution uses an exact built-in/contextual/MCP binding with schema-aware argument
normalization. Every tool call waits for its result before the next model generation.
See [tool jobs](tool-jobs.md) for durable execution and recovery.
See [tools](tools.md).

[The native response package](../packages/llm-response/README.md) handles streamed
tool deltas and local-model XML recovery when native calls are absent.
Reasoning provider fields are wrapped in `<think>` tags for the text view.
Tool errors return to the model as tool results; cancellation remains separate.
The orchestrator bounds a chat run to 100 tool iterations. The configurable
tool-intent guard supplies request notices and at most two corrective continuations
when an action claim has no executed tool call. Private thinking retains
its exemption.
Provider repetition/rate-limit recovery is configurable in [configuration](configuration.md).

## Multipart messages and assets

Image and video thumbnails open the same media viewer as the library, without
leaving chat. Local asset images embedded in Markdown use it too. The viewer loads
the file's metadata and generation prompts and provides download, edit details,
and delete actions, with the same permissions and confirmation as the library.
Video playback controls live inside the viewer.

`MessageContent` has a version and an ordered `parts` array. Versions 1–3 support
text, owned image/audio assets, tool calls/results, and explicitly untrusted
external context. The concrete union is in [types.ts](../apps/clara-ui/src/browser/types.js).
Malformed legacy stored content remains visible as text rather than disappearing.

Assets live in `~/.clara/users/<user-id>/assets/` with authoritative per-asset
canonical `.meta.json` sidecars. Every chat upload uses this user-owned store,
including GIFs, videos, audio, documents and arbitrary files. Existing workspace attachments
under `Incoming/Web` or `Incoming/Android` remain readable. See [storage](storage.md).

## Rolling context and conversation files

Every conversation is a Markdown file under `~/.clara/users/<user-id>/chats/`.
[The format and storage contract](markdown-chats.md) describe headers, metadata,
private/archived/internal conversations, streaming files and durable receipts.

Capacity comes from provider/router metadata or a configured `contextSize` ceiling.
Zero discovers the model limit. When both are unavailable, Core plans against
16,384 tokens. The existing safety estimate and margin remain unchanged. Response
headroom is at most 64,000 tokens and a quarter of the effective window.

[The Go context package](../packages/chat-context) drops the oldest
optional exchanges until the complete request fits. System instructions, the latest
user request, delivered steers and required recovery references remain protected;
tool calls/results stay paired. Reasoning remains archived and is excluded from
normal replay. An essential-input overflow fails explicitly rather than deleting
the current request. Retained messages are selected before image bytes are loaded.

[Per-message compaction](chat-compaction.md) prepares a separate context view in
the background: ten recent transcript messages stay full, while older prepared
entries carry compact text and explicit activity markers. This selection precedes
the token-budget check. There are no running-blob summaries or chat embeddings.
The archive is unchanged by context selection. `chat_read_file`,
`chat_search_files`, `chat_list_files` and `chat_write_file` operate only inside the
owning user's chats directory. Reads and searches enforce private-chat locks;
edits require a matching file hash and an inactive conversation. Complete tool
arguments/results stay in the transcript while model projections remain bounded.
`read_chat_messages` remains available for exact IDs and ranges.

## Overflow recovery and large tool output

The rolling window is checked before every provider request, including tool
continuations. A provider context rejection before output can reduce the planning
window and retry the same request; a rejection after streamed output is terminal.
Oversized tool outputs remain complete in the conversation file. Model projection
uses bounded text and result references, and explicit history/result reads page
through the full data. Retrieving a page does not authorize repeating the action.

## Visible discussion and archival inspection

`search_previous_chats` and `read_chat_messages` default to visible conversational
content. Assistant reasoning and tool calls/results are excluded; literal user
text and quoted code remain unchanged. Results include exact conversation and
message identities, speaker and timestamp; message reads also return attachment
references. Set `include_archived: true` to inspect reasoning and tool traces.
Raw chat file tools retain literal file semantics for archive inspection.

Runtime observations are input-only data. Tool activity and results use separate `<clara_runtime>` JSON blocks; recollections use `<clara_recollection>` blocks beside their triggers. Markup in payloads is JSON-escaped. Source bodies remain participant text. Native tools retain native call/result pairing.

Generated runtime observations are kept out of assistant prose. XML tool-call
recovery excludes runtime data, reasoning, quoted examples and fenced code. The
source-output guard removes echoed leading source headers. Raw provider tokens
remain available in diagnostics; they are not fed back as authored continuation text.

## Self-scheduled follow-ups

In a normal, unlocked chat Clara can discover `chat_follow_up` with
`tools_list({"group":"chat"})` and call `chat_follow_up({"seconds":10})`
to choose another thought after a pause. Omit `seconds` for 30 seconds. Finite,
nonnegative seconds are accepted, including fractions and zero. Invalid values
use 30; there is no feature-specific maximum. Choose what to say when the thought
runs; there is no future reply to draft or conversation identifier to supply.

The pause starts after the entire source turn, including relevant speech/tool work
and result continuations, finishes. The tool result confirms scheduling, not delivery.
One pending choice belongs to this account and conversation; the latest choice
replaces it. A new user message cancels it as soon as accepted, including one in
the chat queue. Runtime observations and recalled memories are not user replies.

The server starts a fresh reasoning-enabled generation in the same conversation,
with current settings/model and its selected agent. It appends a new Clara message
without inventing a user message. The browser may be closed. The `FOLLOW_UP` section
of `CONTEXT.md` tells her she scheduled this continuation herself; the ordinary
New thought button remains independent. Empty visible or reasoning-only output is
allowed. Each choice runs once, and Clara may deliberately schedule another.

Pending schedules survive restart in `state.followUp` inside each account's
canonical conversation Markdown. Go owns validation, completion checks, deadlines,
claims, cancellation, the timer and normal chat-run admission through the
embedded conversations owner and native Core runtime.
All canonical writes apply source invalidation, including native mutations.
Durable run IDs and assistant request receipts prevent a claimed run from being
submitted twice; existing chat/job recovery owns work already started. Failed or
cancelled source turns do not arm a timer. Reverting/removing/editing the source,
archiving/deleting the chat, or replacing away its history cancels the choice.
Busy chats and unfinished jobs defer admission; queued user messages have priority.
Locked or internal sessions cannot start a follow-up. Private thinking, autonomy
and delegated branches do not expose the tool.
Unavailable or damaged conversations defer their own follow-ups without replacing
accepted work or stopping healthy conversations.

This is an available conversational choice, not an instruction to fill silence,
produce emotional support, or schedule another response after every turn.

## New thought button

The **New thought** brain button sits next to Send in normal chats, on desktop and
narrow screens. It is available after a completed Clara response in an unlocked,
unarchived chat. It starts a fresh assistant generation with reasoning enabled,
using the existing conversation. No user message or reflection assignment is
added. The `NEW_THOUGHT` section in `CONTEXT.md` supplies a brief system-context cue:
"No new user message has arrived. Your previous generation has finished. Continue
and generate a follow-up thought, a continuation." It applies throughout this run,
including tool-result continuations, until a real user steer ends the mode.
Ordinary turns omit it. The cue is not saved as a chat message. The selected response is kept uncompressed,
including its saved reasoning. That reasoning is sent in the assistant's native
`reasoning` API field, separate from its visible words, and counts toward the
context budget. Reasoning-only responses are supported. Other historical responses
and ordinary chat requests continue to omit archived reasoning.

Requests use `continue_final_message: false`, `add_generation_prompt: true`, and
`chat_template_kwargs: {"enable_thinking": true, "preserve_thinking": true}`. The
installed vLLM maps `reasoning` to the Qwen template's `reasoning_content`, which
renders inside its thinking section. This preserves recorded reasoning text, not
hidden model state between requests. A selected active reasoning level is
preserved; when the chat is set to off, the run uses an enabled configured
level when available, without changing the chat preference. New output streams into a separate
Clara message. The model may revisit the last exchange, produce another thought,
repeat itself, or stop; this is an experiment, not a promise of productive reflection.

An immediate stop reports **No new thought.** without an empty message. Stop and
reconnect work as usual. A detected
output loop regenerates from the clean request without corrective instructions. Tool/result follow-ups use normal
generation. The context inspector's **Last sent request** shows the actual request.
