# Core host

The Go application owns public HTTP/WebSocket admission and the authentication
and profile lifecycle, settings, identity, instructions, workspace files,
scratchpad, presence, agenda/calendar/todo/event and cooking adapters, and
conversation/session/message/read-state application APIs, media/assets/attachments,
notification delivery, telemetry and diagnostics. It composes the existing
native domain owners, reuses shared storage, and
reads the existing `data/runtime.json`. `server.hostname` and `server.port` remain
the public address.

Songya memory browsing, configuration/statistics, writes and session context
inspection are native HTTP handlers. Catalogue reads reuse Songya's independent
query executable through process-runtime; accepted writes reuse the retained
execution provider and MCP pool. Recall startup, finalization triggers and
quiescence belong to Go, independently of Node. No memory records or retrieval
policy are copied into a second store.

`AuthApplication.Handler` resolves application identity before dispatching native
handlers or forwarding declared legacy paths. `IdentityFrom` supplies that
context to composed domain handlers. Node consumes the resolved identity rather
than implementing a second cookie/service/profile policy.

The two existing processes communicate through private mode-0600 Unix sockets:
`~/.clara/core.sock` for Go owner queries and `~/.clara/legacy-core.sock` for Node
application requests and explicit effects. Owner intent is admitted only on an
actual Unix connection. Public proxy assertions are stripped. The supplied
`shared/service-auth.json` authenticates application service requests; its absence
does not break private IPC or otherwise valid browser sessions.

`NewLegacyHandler` remains composable for the native UI host. HTTP transport does
not replay uncertain actions or alter compression negotiation. Ordinary proxy
requests cannot invoke private effect callbacks. The shared IO adapter starts no
auth subprocess and never falls back to another writer.

Before public admission after a Go restart, Core restores the surviving Node
host's opaque auth observations. Changed guards are mirrored before public
acknowledgement. Private queries remain available during restoration to avoid a
startup dependency cycle. Go owns tool admission, dispatch, resource leases and
execution recovery. [Saved results, attachment publication, checkpoints and
failure recovery](../../docs/go-result-recovery-handoff.md) share those native
owners and existing retained publication receipts. Go also owns live chat state, activity, run views, transcript
streams and the shared live WebSocket. Native chat owns foreground model handles,
queue dispatch, title requests, compaction, recall preparation and their background
lifecycle. Node retains finite physical/data adapters for remaining M4/M5 consumers.
Identity initialization uses the same Go identity owner
as editors and tools. Notification HTTP, logout cleanup and delivery supervision
use the embedded conversation owner and shared authentication owner. Node only
announces readiness/drain and retains opaque checkpoints. Settings
reconciliation configures heartbeat and the retained native MCP/audio/sound owners
directly. Conversation reads recover startup records through LiveRuns under its
existing admission lock; no Node conversation-context callback is required.

Public identity, settings and conversation editors hand their prepared write to that same
opaque checkpoint before publication. A replacement Go owner restores the native
queue, confirms existing revision/record receipts, and completes pending live
settings reconciliation before admitting another device editor. The checkpoint
adds no files and gives Node no publication or recovery policy. Conversation
continuations also retain saved results, so notification recovery cannot overwrite
a newer transcript. Native run subscriptions deliver exact-run cancellation to
the Go model owner; no native writer lock is held during callbacks.

During the tool migration, `domains.Handler.InvokeTool` provides the shared native
application entry point. It reuses registry normalization, path preparation,
permissions and the existing domain owners. Runtime context carries a stable
`callId`, plain execution facts and opaque `next` data. A `next.effect` requests
a typed callback from the current execution host; `outcome` returns its accepted
result or error. The method creates no dispatcher, provider-handle registry or
resource leases.

`prepareOnly: true` retains plain queued context and original arguments in that
same receipt without preparing paths or starting a tool. Only the execution
host's later `dispatch: true` releases a registered invocation; recovery cannot
grant admission. The native registry supplies workflow and memory-write
contracts for every execution startup path, including lazy foreground startup. Canonical cancellation can acknowledge an undispatched
registration. Model budgets, skills, reasoning options and selected MCP
descriptors remain bound to the original context, with live permissions checked
again at dispatch. The execution host retains actual connection/lease handles.

Accepted outcomes stay in `next.completed` and the existing live-host observation
receipt until the job owner durably saves its result and calls with
`acknowledged: true`. Acknowledgement is idempotent. After Go replacement, the
same call ID can retrieve that receipt without another action. If the surviving
receipt cannot be read, `TOOL_RECOVERY_UNAVAILABLE` requests admission retry.
`receiptPending: true` identifies a failed receipt mirror, even when the raw
accepted outcome is already in `next.completed`. Retry that continuation before
canonical settlement; a publication error must not become an action failure or
another dispatch.
The opaque retainer also keeps a completed native receipt when an older
registration frame arrives late; terminal workflow projection can still replace
an earlier completed workflow reply before acknowledgement.

Public `POST /api/chat` uses the same native launch and replay owners as queued
chat. The replaced TS route and separate execute adapter are removed.
See the [cutover handoff](../../docs/go-chat-cutover-handoff.md) for qualification
and release status.

Isolated `spawn_agent` model exchanges execute directly in Go through the
existing response package and JobHost. The same invocation receipt retains the
started exchange and its raw returned completion. A lost unfinished exchange is
unknown and is never automatically inferred again. Generic agent effects dispatch
their canonical workflow child directly, preserving the original parent, profile,
workspace and iteration rather than routing through Node to admit that same job.

Conversation reads, edit guards, follow-up and autonomy-rest tools use native
live-run facts. Clear captures its original target before editing, retains native
history-cleared/abort state and persists existing job cancellation intents before
acknowledgement. The existing execution owner settles those jobs asynchronously,
retaining accepted outputs and resources until physical completion.
Conversation change/read-state publication, recall warming and scheduler wakeups
are native. Remaining editor initialization and physical voice reconciliation use
existing Node adapters; private work does not wait for Node change subscribers. Deletion
reserves native admission and waits for every accepted job and Go invocation's
cleanup, including terminal runs whose reconnect replay has expired. Native
facts and cancellation bind the existing Go lifetime without waiting for a
physical-provider handoff to drain the inference being cancelled.

Unavailable or damaged authorization metadata retains the queued/path continuation
for repair, with native `storage`/`retryable` classification. Permission denials
and intentional conversation deletion remain definitive. Restoring opaque source
observations performs no filesystem access; each operation validates its source
when needed, keeping independent documentation reads usable after replacement.
Permission changes during a cwd callback are checked before starting a mutation;
accepted local publication continues through cancellation. The registry facade
and callers use this entry point through the integrated Go execution host.
Finite physical adapters and their removal milestones are
listed in [the tool handoff](../../docs/go-tool-registry-handoff.md).

The identity-reference callback emits `subconscious-completion` with plain
`client`, `params` and `options`. Its host returns `{completion, elapsed_ms}` or
raw error fields, including optional `status` and `body`. The existing response
package owns extraction and UTF-16 HTTP error truncation for both the callback
and remaining background callers. Topic mutations retain their result before
waking the native thinking owner. Follow-up source/run snapshots and native
privacy checks share the conversation owner. Notifications retain canonical
deduplication and deletion observations before posting, then publish native
read-state activity without posting again.

`thinking_runtime.go`, `thinking_autonomy.go` and `thinking_work.go` compose the
existing conversations policy with ordinary chat, profile discovery and three
native timers. `chat_retained.go` retains the original background request,
interpreter continuation and returned outcomes in existing opaque observations.
Physical model requests and raw streaming events remain in the native execution
lifetime until canonical publication and checkpoint cleanup are acknowledged.
No second conversation store, scheduler policy or resource authority is created.
See [the runtime handoff](../../docs/go-thinking-runtime-handoff.md).

Workflow tools use native producers for manual runs, media generation, selected
agents and loop result readers. They dispatch through the canonical execution
host and its current job linkage, receipts and resource leases. Selected playbook
agents compose the native response loop and tool/context owners directly. Their
existing invocation retains the returned answer, immediate child receipts and
selected MCP generation leases until canonical publication and acknowledgement.
Preparation can recover before marking inference dispatched. Each physical model
request runs in the existing Go response worker, retained by the same provider
owner that holds physical commands. Core resumes its Go tool loop from the latest
prepared round, replaying received response frames and reusing accepted tool IDs.
The original request, returned answer and connection leases remain available
until canonical acknowledgement. A missing accepted request retains its uncertain
outcome instead of repeating inference.
The queue's runner adapter now registers playbook invocations in Core. Native
actions compose the canonical pump, cursor, prompts, tools and Go-hosted JavaScript
helpers. Exact process effects and record publication use the existing retained
physical/data adapters. Root JavaScript VMs and helper modules run through utility
modes of this same executable, before application stores or listeners open. Their
original processes, unanswered preparation requests and results survive Core
replacement in the existing physical-call owner. Core retains each helper frame
before its intent, so argument preparation can resume without repeating accepted
work. No Node evaluator or duplicate application supervisor is started. The
bundled preparation and reference helpers also execute directly in Go through
`--playbook-helper`, using the same physical receipt and checkpoint path. Media
provider and queue-supervisor handoffs remain M4.4 and M4.5 respectively.

Core also owns bounded playbook replay, UTF-16 token tails, reconnect cursors,
truncation, terminal events and expiry. Public playbook WebSocket subscriptions
read the native stream directly. The retained Node adapter carries opaque replay
observations and physical legacy SSE/abort handles; it supplies the canonical run
record through the existing single storage owner. Core replacement restores the
remaining expiry budget, and disconnecting a viewer does not cancel execution.

Automation tools use the existing `agenda.Automations` owner and runtime file
handle. One native `ruleStage` returns its public value and existing prepared
envelope together; the invocation receipt retains both before publication. Lost
replies resume that frame rather than allocating a second rule. Directory and
known-record observations travel in the existing agenda checkpoint. The Node
adapter supplies only its established runtime scope and an idempotent refresh
nudge for the existing M5 scheduler. API consumers retain their current
transaction adapter until those callers move.

MCP presentation also uses this registry: canonical names, collision hashing,
provider descriptions, localization and nested schemas have one native owner.
The same owner builds the `tools_list` discovery schema and localized group
presentation from the conversation owner's authorized groups.
The adapter reattaches the original live handle by its returned index, preserving
connection identity. Native invocation emits `mcp-connect`, borrows the selected
generation through the existing pool lease until caller publication, checks
current permissions, then emits `mcp-call` or fallback
`mcp-search`. Raw outcomes and stable image IDs are retained before publication
through the shared media owner. Repair cannot repeat the provider call.

Native `list_playbooks`, `run_playbook` and `read_playbook_run` producers share the
same definition lookup, inner-profile policy, input validation and run formatting.
They retain raw M4 outcomes before validating output attachments through the media
owner. Embedded speech needs no persisted media record. Starting, waiting for and
cancelling manual runs, and bounded reads of existing runs, remain data effects
to the current M4 execution host. Manual tool runs preserve their original queue
and reasoning options independently of the media workflow helper.

Native recognition tools prepare options, inspect authorized workspace/media
sources, and shape capability, transcript and saved-recording results. Each raw
M5 outcome is retained before presentation. Microphone capture and recognition
use the existing audio execution owner; failed recognition preserves the saved
recording for explicit transcription retry instead of starting another capture.

Speech tool producers share the native registry's parameter schemas and the
same media owner for clone prompts and standalone replay recipes. Embedded speech
keeps an opaque attachment identity and delivery settings rather than creating
audio files. Batches retain each completed clip before preparing another; a later
failure does not regenerate completed passages. Voice preparation, clone-prompt
generation, bounded recipe references and playback run in the retained native
execution process with the embedded audio host. Phone PCM is forwarded directly
there; native display execution reads its guarded configuration. JSON parsing
and its useful diagnostics are native. Accepted provider bytes and playback metadata survive local source,
publication or presentation repair without repeating the physical operation.

Go also owns authenticated audio/device/recording/replay APIs, shared meter
subscriptions, focus leases, listener reconciliation and voice-command submission.
The retained execution process owns physical resources, original focus sequences,
unacknowledged transcripts and audio receipts. Canonical chat append identities
prevent duplicate spoken messages or replies after lost acknowledgements.
Core replacement reattaches; full-owner quiescence drains accepted recognition
and retains deliveries until authorization and canonical submission settle.
Native sound orchestration owns default/temporary breathing, settings application,
foreground interruption and response sequencing in the same audio lifetime.
Sound catalogs and archive mutations use the existing sounds/media owners and
pending frames. Display configuration remains M5.7; its adapter exchanges data
with the native audio owner, never PCM.

Queued jobs without a selected binding request the same `mcp-connect` effect;
the physical holder returns `{handles: [...]}`. Native code retains that one
leased discovery and resolves its exact canonical name before authorization and
execution. Recovery neither guesses a server prefix nor reconnects another pool.
The physical holder uses the integrated execution host. Foreground, generic-agent,
queued and playbook callers use this shared native invocation path. Independent
background MCP clients retain their service adapter until M5.

The lighting producer emits only finite `lighting` effects with plain controller
arguments. Native validation and result formatting reuse the existing invocation
receipt. The retained native execution provider composes the lighting application
directly, including saved programs, playback and shutdown. The Node lighting
adapter and worker are removed. Catalog ordering shares the workspace owner's ICU comparator,
including UTF-16 names; there is no separate application sorting policy. Nested lighting schemas read their configured description strings from the
same native loader; argument normalization needs no description-file access.

`Server` drains ordinary HTTP and cancels active upgraded tunnels on shutdown.
That closes transport connections, not the legacy process or its accepted jobs.
Full application operations coordinate both service units; a Go-only restart
keeps the legacy execution owner alive. Remove the temporary proxy and legacy
unit with their last real caller in M7.

Build with `npm run core:build`; check with `npm run core:check`.

The production entry holds an exclusive claim on the existing Clara directory.
The native `.bin/clara-configure` operator command shares the running settings
owner, or takes the same claim for an offline edit. It never falls back after an
uncertain request. `npm run core:build` builds both executables.

Media queries, streamed publication and codec processing share one `media.Owner`.
The native media tool callbacks use that owner for validation and result
projection for `attach_image`, `save_media`, metadata edits, stitching and frame
extraction. `view_image` and MCP image inspections read original bytes into model
observations without publishing an asset, copying its file or creating a sidecar.
Those observations do not become saved chat image attachments.
Imports retain their publication identity and
accepted projection before presentation. Codec callbacks retain each accepted
frame before looking up its metadata or requesting another frame; later failures
preserve the completed frames. Prepared metadata edits confirm an already-applied
patch without overwriting newer fields, and reject changed owners or patch fields.
Remaining
Node callers supply their trusted store scope. Archived breathing-preset
inventory, labels and deletion run directly in Core's shared media owner. Stitch/frame
effects use the existing execution host's shared codec wrappers until its handoff.
Remaining Node consumers use private data/stream interfaces; there is no separate
media writer or telemetry worker. Slow uploads and codecs do not hold the
catalogue lock. Destination/source observations reach the surviving execution
host before publication, and interrupted retained uploads can resume matching
uncommitted prefixes without replacing accepted metadata.

Reference discovery uses the same conversation owner and notification guard.
Pending playbook records come from their existing owner. Cleanup uses the existing
canonical deletion intent, retiring each settled backend from its remaining target
list. Core owns the cleanup timer, per-intent coalescing and acknowledgement
recovery. Precise Python process and video DELETE effects retain their outcomes in
the existing physical-call owner until local acknowledgement; Core replacement
does not repeat accepted cleanup. Active cleanup remains in the native media-busy
count even after its HTTP observer disconnects. History retention also runs in
Core, using pending tool references from the conversation owner and pruning through
the current sole playbook writer. The queue supervisor remains M4.5; speech,
preset editing and playback retain their existing execution hosts.

Go serves media headers, ranges and bytes, including the private reader used by
native display/audio callers. Telemetry sampling and activity projection share
one native sampler; the execution host supplies its current activity fact after
collection. Diagnostics uses native settings/path expansion, LLM metadata and disk
reads, with MCP/audio facts from retained native execution and playbook facts
from the embedded owner. Core starts the sampler and heartbeat independently of
Node. The heartbeat reports actual Go runtime/process measurements. Native
weather uses the existing MCP pool with one coalesced cache per generation; URL
summarization HTTP requests and accepted responses belong to retained execution.

## Automation and calendar services

The application starts automation supervision/activity subscriptions and calendar
MCP synchronization directly in Go. Node startup does not control these services.
Automation actions compose the existing notification, agenda and retained native
model owners. Calendar sync composes the existing reconciliation engine and MCP
pool; remote calls do not hold event-store locks.

Prepared automation frames/results and calendar directory observations cross Core
replacement through the existing retained checkpoint. Model recovery observes the
original physical request. Calendar recovery confirms accepted pending writes in
complete snapshots before acknowledging them. The application creates no parallel
journal or scheduler. See the [handoff](../../docs/go-automation-runtime-handoff.md)
for qualification status; the milestone remains open until integration and release.

SOUL daily and manual reviews run in [the native application runtime](domains/soul_runtime.go).
The same conversation and identity owners select/acknowledge reactions and publish
complete reviewed definitions. Model and MAGI requests use the existing retained
executor; prepared publications and terminal decisions survive Core replacement
without replaying accepted work. `.bin/clara-soul` addresses this running owner
for update/count/list/mark and read-only inspection, without a Node dependency.
The 03:00 process-local trigger rearms on restart; admitted reviews resume.

## Phone display and mobile access

Core owns the existing mobile tunnel's loopback listener and HTTP/WebSocket
forwarding in [mobile.go](mobile.go). Pairing, proof, handoff and cookies share
Core's authoritative auth owner. The proxy strips internal credentials, preserves
expected-user guards, enforces Host/origin and bootstrap bounds, streams without
buffering, and closes existing connections after revocation, expiry or shutdown.
Startup failures retry. Positive configuration-directory/file observations travel
in the existing auth observation handoff; no tunnel is provisioned or restarted.

[Display HTTP](domains/display_http.go) and tools share native input preparation,
media visibility and public-conversation checks. Phone calls and browser launches
use the existing retained physical invocation owner. Accepted cues/results survive
Core replacement; lost replies do not cause resends. Attention speech reuses native
speech preparation and direct CPU PCM forwarding. Quiet never starts synthesis.
The gallery exposes only the primary/shared library's five latest safe generated
images and rechecks access for each file request. Dedicated tokens and fixed local
conversation URLs stay server-owned. See [the handoff](../../docs/go-phone-mobile-handoff.md)
for review and release status.

## Terminal and desktop connections

[Terminal hosting](terminal.go) authenticates through Core and keeps shell
execution in the retained native executor's toolbox environment. A native worker
uses process-runtime's existing PTY, child admission, resize, acknowledgement and
session cleanup protocol. Losing Core closes the executor connection; losing the
executor closes the worker's admission/control pipe. A lost worker invokes cleanup
for the original recorded process identity. Input and commands are never replayed.

[Desktop hosting](domains/desktop.go) reads guarded operator configuration,
checks the current account and owns Guacamole framing and the complete RDP
handshake. Credentials and destinations remain server-owned. Browser input cannot
replace that handshake. Direct bounded I/O provides backpressure; disconnect and
shutdown close both network sides. The browser retains its pinned Guacamole
client. See [the handoff](../../docs/go-terminal-desktop-handoff.md) for release status.
