# Chat system

Chat owns sessions, durable multipart messages, assistant runs, tool continuations,
context snapshots, and replay. The web and Android clients use shared content and
stream contracts. The HTTP API offers structured and plain-text stream formats.
Substantive work can use [conversation goals](chat-goals.md), saved server-side
in session metadata and restored across context compaction and job continuations.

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
remove newer streamed content. The busy indicator and open reasoning follow the
active assistant message ID, including while another user instruction is pending.
Queued sends appear in the transcript, with failures and retry controls beside
the composer.
The queue state also reports the actual active run and pending steering IDs,
including goal continuations. A steer acknowledgement reports whether its
receipt still awaits delivery, so retrying an already-consumed receipt does not
show it as queued again.

Direct `POST /api/chat` accepts required `messages` plus optional `sessionId`,
`agentId`, `skillId`, `temperature`, and `maxTokens`. With a session it persists a
run; without one it is ephemeral. A direct request does not provide the queue's
receipt/idempotency contract. An already-running session returns 409.

`POST /api/chat/steer` accepts `sessionId`, `content`, and an optional retry-safe
`requestId`, persists the user message
immediately, and delivers it at the next active-run step boundary. The `steer`
event lists delivered IDs and the new assistant message row. Queueing a later turn
and steering the current turn are distinct operations.

## Streaming and replay

Send `X-Clara-Chat-Stream: structured` for newline-delimited JSON with
`Content-Type: application/x-ndjson`. Without the header, the response is
`text/plain` with inline tool/reasoning markers. There is no SSE chat-response
transport; activity and audio meters use SSE separately.

Structured events include text, context usage, notices, paired tool calls/results,
image/audio parts, steering, context snapshot commits, and errors. `eventIndex`
provides a replay cursor. [The shared stream parser](../packages/clara-shared/src/streams.ts)
and [event types](../packages/clara-shared/src/types.ts) define the full shapes.
The parser accumulates one ordered `MessageContent`; prose previews are derived
when needed rather than building a second transcript containing tool payloads.
Core exposes typed committed-event subscriptions. Pipe uses those subscriptions
directly, and the HTTP adapter owns NDJSON/plaintext serialization.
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

[context.ts](../src/lib/server/chat/context.ts) rebuilds the leading system message
from current time/workspace, agent/skill instructions, SOUL/USER, runtime policy,
chat voice preferences, and bounded memory/event context. External phone/file
content is explicitly untrusted evidence. Generic autonomy uses its separate
identity scope; see [autonomy](autonomy.md).

Every run initially exposes `tool_search` and permitted tools marked Common in
Settings > Tools. Search loads a bounded set of matching tool schemas for subsequent
model steps, using exact-name lookup or focused keyword matching ranked by BM25.
Search-selected definitions expire after the next completed model step unless
invoked; only Common and invoked tools persist within this run. Searches report
disabled named tools and unavailable sources explicitly. A later run starts with
Common tools again. Legacy group discovery
calls remain executable for historical messages but are no longer advertised.
Execution uses an exact built-in/contextual/MCP binding with schema-aware argument
normalization. Wait/async execution and accepted-job completion are described in
[tool jobs](tool-jobs.md); acceptance does not mean a detached action finished.
See [tools](tools.md).

[assistant-turn.ts](../src/lib/server/chat/assistant-turn.ts) handles streamed
native tool deltas and local-model XML recovery when native calls are absent.
Reasoning provider fields are wrapped in `<think>` tags for the text view.
Tool errors return to the model as tool results; cancellation remains separate.
The orchestrator bounds a chat run to 100 tool iterations and the intent guard
can request corrective tool use when an assistant's visible response claims action
without calls. Reasoning inside `<think>` blocks is excluded from that check.
Provider repetition/rate-limit recovery is configurable in [configuration](configuration.md).

## Multipart messages and assets

`MessageContent` has a version and an ordered `parts` array. Versions 1–3 support
text, owned image/audio assets, tool calls/results, and explicitly untrusted
external context. The concrete union is in [types.ts](../packages/clara-shared/src/types.ts).
Malformed legacy stored content remains visible as text rather than disappearing.

Still images become native image inputs from the user's asset store. Compatible
local providers receive video/GIF as temporal input; other files remain explicit
`@/` paths with MIME/size/provenance so Clara can inspect them with tools.
Images and speech generated by tools are attached automatically to the assistant
message before publication and persist through cancellation/history reload.
Completed tool image attachments become native vision observations on subsequent
model turns, including after reload, without creating user transcript rows.
Host playback is distinct from browser playback. See [images](images.md),
[voice](voice.md), and [Android attachments](android-attachments.md).

Assets live in `~/.clara/users/<user-id>/assets/` with metadata in that user's
`.sessions.sqlite`. Shared workspace uploads live under `Incoming/Web` or
`Incoming/Android`. See [storage](storage.md).

## Context compaction and transcript preservation

Context capacity comes from provider/router metadata or a trusted `contextSize`
override. Zero means discover the model limit, not unlimited context. Metadata
is cached at most 60 seconds and authoritative model removal invalidates it.
If capacity is unknown and no override exists, dispatch fails with a configuration
error. The safety guard remains active when automatic summarization is disabled.

Default policy reserves 25% of capacity, keeps up to 16,000 recent tokens, and
requests an 8,000-token summary. Core checks the complete request before each
model call, including tool continuations, and considers actual provider usage
after responses. System content, tool schemas, multimodal input, and tool output
all contribute to the estimate. The latest user turn and delivered steers remain
protected. Recent native tool calls and results stay paired.

Persistent compaction does **not** replace or delete the raw transcript:

1. [compaction.ts](../src/lib/server/chat/compaction.ts) summarizes older completed model/tool exchanges
   from the current working context with a bounded request and an explicit untrusted-transcript boundary.
2. [context-store.ts](../src/lib/server/chat/context-store.ts) transactionally
   stores the summary, raw-source links, retained tail, and a new active snapshot.
   A changed snapshot causes a stale-commit refusal rather than overwriting it.
3. Core emits `context_snapshot_committed` with `snapshotId` and
   `summaryMessageIds`. Clients refresh context indicators; they do not PUT a
   shortened transcript back to the messages route.
4. Summary sources remain retrievable with `read_chat_messages(summary_id=...)`.
   Nested summaries retain links to original raw messages.

Before the next model request, a completed exchange is finalized and its
continuation receives a new assistant row through the existing stream protocol.
An ongoing user-visible run can therefore contain multiple durable exchanges.
Automatic compaction keeps the current request, delivered steering messages and
the newest completed exchange verbatim, including native tool pairs and images.
Older completed exchanges within the same user turn are eligible for summarization.
A previous summary alone is never rewritten as though new work occurred.

Manual compaction uses `POST /api/sessions/[id]/compact`; active summaries are
readable at `/context-summaries`. The messages PUT/DELETE routes still exist for
explicit user history edits, independently of compaction.

Planning estimates use calibrated UTF-8/token ratios; dispatch uses more
conservative allowances for identifiers, structured JSON, non-ASCII, and media.
They are approximations because the provider lacks a preflight tokenizer.
Successful provider usage remains authoritative for the completed request.

## Overflow recovery and large tool output

If summarization fails, returns an empty response or produces an oversized
candidate, Clara continues by removing the oldest completed exchanges from the
active model context. Current requests and steering remain intact, with newest
work retained whenever it fits. Native tool calls, results and image observations
belong to the same durable exchange and are evicted together. The trimming target
leaves headroom for more work.

The retained message IDs and covered-history boundary are saved in the existing
context snapshot tables. Restarting restores that trimmed view without reloading
the discarded context. Raw transcript messages and canonical tool results remain
available. A trim creates no semantic summary or retrieval-only placeholder.
Summarization is retried after at least five more model requests, while additional
trimming remains available throughout that interval. If snapshot storage itself
fails, the in-memory emergency projection still permits work to continue.
System instructions, tool schemas and protected requests still have to fit the
provider's capacity; history trimming cannot reduce those essential inputs.

Tool output uses a shared bounded model view, while full job results and arguments
remain in the job ledger. Normal execution, background delivery, status/wait/cancel,
recovery, and loop pages return durable references instead of injecting large outputs.
The per-result byte budget is at most 12,000 and adapts to the model window during
execution and recovery. Recovery checkpoints have an aggregate budget and paged
manifests; their data is an assistant observation, separate from short trusted system
instructions. Completed and unknown matching accepted jobs are reused during
recovery after argument normalization, including calls with new provider IDs.

Checkpoints are saved before model dispatch. Incorporation markers are recorded
only after a model turn succeeds, and identify the result version and outcomes
actually presented. A restart can recover the same manifest without copying output.
The essential inputs are checked before compaction; the final assembled request is
checked again before dispatch, reserving response space and reporting the token
cost of instructions, schemas, user requests, and observations when it cannot fit.

Non-job oversized output uses managed storage with SHA-256 and session ownership;
filesystem failure falls back to database retention. The normal model byte limit
also applies when both storage paths fail, with an explicit receipt telling the
model to inspect existing state before continuing. Full managed output remains
pinned while its conversation, queued request, or owning workflow is unfinished.
After those pins end, the 30-day retention threshold permits cleanup. Repeated
materialization of the same session/call/content reuses its saved reference.
`read_tool_result` reads exact output in pages of at most 4,000 UTF-8 bytes;
job/loop references reuse their canonical records and have no independent expiry.
See [managed result files](../src/lib/server/chat/tool-result-files.ts) and
[tool jobs](tool-jobs.md#bounded-model-context).

Recovery metadata is logged in user-private `context-recovery.jsonl` (1 MiB plus
one rotated file) without conversation bodies/media. See [run logging](run-logging.md).

## Search, privacy, and notifications

`search_previous_chats` combines lexical search with optional embedding search.
It includes durable autonomy transcripts while keeping internal sessions out of
ordinary chat navigation. `read_chat_messages` retrieves precise raw ranges or
summary sources. See [memory and recall](memory.md).

Private chats store a scrypt password verifier; unlock state is per user/session
in memory and expires on process restart. Privacy/unlock APIs gate protected
history and execution with 423 when locked. Privacy is access control, not
at-rest transcript encryption or OS isolation from the service owner.
Archived/locked sessions retain queued work until usable again.

System notifications use a reserved per-user session and durable paired-device
delivery. They do not count as foreground chat activity or trigger ordinary chat
completion feedback loops. Phone alerts and retained notification awareness are
separate data flows; see [notifications](notifications.md).
