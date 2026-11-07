# Core host

The Go application owns public HTTP/WebSocket admission and the authentication
and profile lifecycle, settings, identity, instructions, workspace files,
scratchpad, presence, agenda/calendar/todo/event and cooking adapters, and
conversation/session/message/read-state application APIs, media/assets/attachments,
notification delivery, telemetry and diagnostics. It composes the existing
native domain owners, reuses shared storage, and
reads the existing `data/runtime.json`. `server.hostname` and `server.port` remain
the public address.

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
startup dependency cycle. Node keeps chat/tool execution, resource leases and
unmigrated domain owners. Identity initialization uses the same Go identity owner
as editors and tools. Notification HTTP, logout cleanup and delivery supervision
use the embedded conversation owner and shared authentication owner. Node only
announces readiness/drain and retains opaque checkpoints. Settings
reconciliation callbacks remain with the Node resource executor.

Public identity, settings and conversation editors hand their prepared write to that same
opaque checkpoint before publication. A replacement Go owner restores the native
queue, confirms existing revision/record receipts, and completes pending live
settings reconciliation before admitting another device editor. The checkpoint
adds no files and gives Node no publication or recovery policy. Conversation
continuations also retain saved results, so notification recovery cannot overwrite
a newer transcript. Live aborts, cancellation and subscriptions remain callbacks
to the execution host; no native writer lock is held during those callbacks.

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
grant admission. Canonical cancellation can acknowledge an undispatched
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
Unavailable or damaged authorization metadata retains the queued/path continuation
for repair, with native `storage`/`retryable` classification. Permission denials
and intentional conversation deletion remain definitive. Restoring opaque source
observations performs no filesystem access; each operation validates its source
when needed, keeping independent documentation reads usable after replacement.
Permission changes during a cwd callback are checked before starting a mutation;
accepted local publication continues through cancellation. Remaining callbacks
and production execution-host wiring are still tracked by M3.3/M3.4.

The identity-reference callback emits `subconscious-completion` with plain
`client`, `params` and `options`. Its host returns `{completion, elapsed_ms}` or
raw error fields, including optional `status` and `body`. The existing response
package owns extraction and UTF-16 HTTP error truncation for both the callback
and remaining background callers. Topic mutations retain their result before the
`conversationAutonomyTimers` callback; that callback only reloads the existing M5
timers. Follow-up source/run snapshots and native privacy checks share the
conversation owner. Notifications retain canonical deduplication and deletion
observations before posting, then publish subscriptions without posting again.
These producers do not complete the remaining callback/facade cutover.

Workflow tools return `next.effect` with `kind: "workflow"`, their prepared
`name`/`args`, and plain `context`. The M3.4 driver must use the current canonical
job and existing workflow policy; this entry point does not register another job
or coordinator. The returned outcome uses the same completion and acknowledgement
receipt as other tools. Production workflow integration remains in progress.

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
The adapter reattaches the original live handle by its returned index, preserving
connection identity. Native invocation emits `mcp-connect`, retains the acquired
generation, checks current permissions, then emits `mcp-call` or fallback
`mcp-search`. Raw outcomes and stable image IDs are retained before publication
through the shared media owner. Repair cannot repeat the provider call.
Queued jobs without a selected binding request the same `mcp-connect` effect;
the physical holder returns `{handles: [...]}`. Native code retains that one
leased discovery and resolves its exact canonical name before authorization and
execution. Recovery neither guesses a server prefix nor reconnects another pool.
The physical holder and production MCP callback cutover remain M3.4 integration
work; legacy internal MCP clients still retain their current adapter.

The lighting producer emits only finite `lighting` effects with plain controller
arguments. Native validation and result formatting reuse the existing invocation
receipt. The dedicated M5.6 adapter calls the current lighting controller and
returns raw state; it owns neither tool policy nor another hardware/store owner.
Production driver integration and removal of the legacy lighting callbacks remain
open. Catalog ordering shares the workspace owner's ICU comparator,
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
The `media_list`, `media_get`, `get_available_assets_tags` and `view_video`
callbacks also use that owner for validation and result projection. Remaining
Node callers supply their trusted store scope; archived breathing-preset
inventory remains a data callback to its M5 owner.
Remaining Node consumers use private data/stream interfaces; there is no separate
media writer or telemetry worker. Slow uploads and codecs do not hold the
catalogue lock. Destination/source observations reach the surviving execution
host before publication, and interrupted retained uploads can resume matching
uncommitted prefixes without replacing accepted metadata.

Reference discovery uses the same conversation owner and notification guard.
Pending playbook records come from their existing owner. Cleanup uses the existing
canonical deletion intent, retiring each settled backend from its remaining target
list. The Node timer and physical cleanup executor remain until M3-M5; accepted
cleanup waits for local acknowledgement repair without redispatching the effect
or blocking unrelated intents. Generation/playbooks, speech, preset editing and
playback retain their actual execution hosts until those milestones.

Go serves media headers, ranges and bytes, including the private reader used by
remaining display/audio callers. Telemetry sampling and activity projection share
one native sampler; the execution host supplies its current activity fact after
collection. Diagnostics uses native settings/path expansion, LLM metadata and disk
reads, with narrow actual MCP/audio/playbook facts from their retained owners.
