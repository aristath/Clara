# Playbook supervisor handoff

Scope: M4.5. Pinned TS predecessor: `7060c695f89bdbfe143c9f084e9a901a92f9f4a9`.
Runtime release: `5a13d838383e1a66018dd5df7623dd454d566a49`, integrated,
pushed, built and verified on production.

## Boundary being transferred

M4.1–M4.4 already own execution policy, JavaScript evaluation, helper preparation
and generation orchestration in Go. The remaining Node host still selects queued
work, admits manual runs, transports streams and retains physical lifetimes and
canonical publication transactions. Moving the queue loop alone does not close M4.

| Responsibility                                                      | Predecessor owner                                                                 | Required handoff                                                                                 |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Explicit/manual admission, priority, deduplication and dispatch     | `manual-runs.ts`, `queue.ts`, `queue-worker.ts` around native policy              | Native application supervisor; one dispatcher; retain run-as and triggering identities.          |
| Runtime records and prepared publication                            | `packages/playbook-runtime` behind `runtime-files` and its Node-supervised worker | Same native writer and formats, using direct Go operations and retained prepared results.        |
| Physical calls, accepted outcomes and cleanup handles               | `JobProviderCalls` in `job-effects.ts`                                            | Retained Go lifetime independent of a replaceable Core observer; no new ledger or lease manager. |
| Root VM and lazy callback arguments                                 | Go JavaScript worker retained by `playbook-javascript-effect.ts`                  | Same worker/protocol, retained in Go; reconnect rather than evaluate again.                      |
| Model request frames, exact processes and canonical record receipts | Node physical adapters around existing native packages                            | Native physical execution with unchanged acceptance, uncertainty and acknowledgement contracts.  |
| Active playbook guards, stream delivery and replay snapshots        | Native decisions with Node controllers/listeners                                  | Native guards and transports; cancellation targets the accepted run, not a replacement.          |
| MCP connections/leases and opaque application observations          | Native MCP implementation and Go-authored snapshots retained through Node         | Rehost the existing facilities once; remaining Node callers use the same owner.                  |
| Public playbook, queue and history callers                          | Legacy HTTP, tool and background adapters                                         | Native routes and calls, preserving auth/profile visibility, SSE and reconnect.                  |

Canonical queue/run/step/output/event/checkpoint formats stay unchanged. The
conversation job owner remains the sole resource-admission authority. Shared
filesystem access uses `packages/storage`. No provider action is shadow-executed.

The retained physical lifetime is necessary: a Core-only replacement must not
terminate a live VM, accepted process, model request or returned result. Its Go
replacement must retire the corresponding Node owner before activation. Any
remaining M5 service callback stays a declared capability boundary, not a fallback
implementation of a migrated playbook operation.

## Starting evidence and qualification

The predecessor's 15 physical-call tests passed under Node 24. Native physical
contracts cover retained identity, input/output isolation, profile isolation,
cancellation and shutdown causes, lazy callback control, consumed console offsets
and retryable cleanup. The existing native playbook integration checks now use
the production Go physical-call/JavaScript implementation instead of a duplicate
test-only worker host; they passed under the race detector.

The direct runtime interface reuses the existing file writer, transactions and
recovery timer. A prepared publication retains its original returned value and
redo operation; commit repair does not allocate another event or revision. Tests
cover partial event publication, interleaving prevention and refusal to apply a
prepared operation to another root. Canonical storage/helper/JavaScript race tests
passed after introducing this interface.

The retained native role now has a private Unix endpoint and a
`core --execution-provider` entry point. It composes the existing runtime writer,
physical-call receipts, JavaScript worker, model transport, exact processes and
MCP owner. Core's transferred callback routes and auth observations explicitly
target that role. Its MCP settings lookup calls the existing Core settings/path
owners; it does not open another settings store.

The native queue supervisor uses the existing playbook continuation for its
current phase, accepted item and publication result. Controlled assembled checks
use the actual writer, native JavaScript and physical process owners. Concurrent
start requests execute once. Core replacement during a live VM/child process
preserves both physical effects and publishes their original result. This exposed
and fixed a detachment path that could publish cancellation when only the observer
was being replaced.

A separate real-process check runs the native owner with Node absent from its
PATH. SIGTERM drains an accepted shell and keeps its original receipt until the
matching acknowledgement; another profile cannot observe it. TCP requests cannot
acquire private-owner access. Runtime queries cannot bypass atomic mutation.

The remaining M5 device/application bridge now exposes finite effects with only
in-flight cancellation controllers. It does not wrap native calls in another
receipt registry. Explicit cancellation leaves the original response connection
alive for late acceptance. A control arriving before admission retries only the
idempotent cancellation message. The original 15 physical-call contracts and two
new finite-leaf contracts pass under Node 24; the native cancellation bridge also
passes its HTTP race check. Missing or lost leaf outcomes remain uncertain and
cannot become permission to replay the external action.

Native manual admission now shares the canonical writer and queue. Public manual
run and batch queue routes preserve receipt negotiation, legacy SSE, authenticated
execution identity, structured inputs, deduplication and exact-run cancellation.
Independent expectations captured from the unchanged TS admission function cover
default/caller/global execution identity, accepted-run attachment and conflicts.
The complete native manual route group passes under the race detector.

Tool-initiated manual runs now use that same native admission and canonical
waiter. A lost admission reply across Core replacement retains the original job,
run and physical effects. User cancellation addresses only its accepted run;
shutdown leaves useful queue work running. Controlled assembled race checks
exercise both paths. Canonical finished runs acknowledge confirmed physical
outcomes after terminal publication, while uncertain action trees remain retained.
A real script-failure regression reproduced stranded process receipts before the
cleanup correction; the same test passes afterwards without repeating execution.

Run-history facts now read the sole native runtime writer; the former TS reader
module is removed. Assembled history checks preserve opaque inputs, step/event
detail and private-run visibility without a Node data adapter.

The native owner now also retains opaque source, domain, conversation and auth
observations. Node clients use its private endpoint without duplicate snapshot
maps or a random substitute host identity. The native retainer passes the 38
independent predecessor traces, positive auth guard checks and the original
client assertions. Outer wire decoding preserves negative zero and nonfinite
numbers without interpreting a literal user field named `numbers` as metadata.

Remaining Node MCP consumers use the same native pool. Their leases and cancel
IDs are scoped to transport-established process identities. Consumer shutdown
cannot retire native playbook leases; confirmed exited consumers are reaped by
the pool's next operation. Fresh pool lifetimes use distinct generation IDs, so
a stale selection cannot bind to a new connection. Native race checks and the
existing MCP client tests cover these boundaries.

Integration also preserves production's [per-profile tool exposure](tools.md)
and [compact recall projection](chat-compaction.md). A pinned playbook prepares
Songya's user-specific write schemas and guidance through its original selected
generation, without acquiring another connection. The native regression checks
the user/generation boundary and stable definitions after direct tool use.
Recall keeps the complete original text, record fields and relationships; source
records and injection placement remain unchanged. These existing deployed
features were handed off by their owner before preparing the combined release.
Inference backend changes and live configuration remain outside this release.

Asset and server/test builds resolve the shared module from the checked-out
repository. Linked development dependencies cannot supply an older normalizer
that silently removes exposure choices when saving Settings. The complete native
Settings browser check verifies save/reload and denial behavior through Go payload
validation. Strict-template recall checks retain the approved canonical ID, full
text, message ordering and unchanged source messages.

The Node physical receipt registry, native-effect dispatch branches and unused
JavaScript/model/record adapters are removed. Record-publication assertions now
use the real native writer. Native tests preserve all four raw terminal run
outcomes, cancellation racing a saved result, cancellation before admission and
exact original manual inputs. Native context/MCP lease checks replace the removed
Node context bridge's assertions; reference/prune callbacks now target the sole
native writer directly.

Go application entries now start the native queue and history cleanup. Node
startup no longer starts or stops either supervisor. The remaining TS queue
module is a data-only client for callers still being retired. A real-process race
check starts Core and the retained execution role with an empty PATH, runs an
editable JavaScript workflow and shell child, kills Core, and verifies automatic
resumption, the original output, exactly one of each file effect and no stranded
physical receipt. No Node application or provider callback participates in that
qualification.

The browser/disposable-owner harness runs the same native provider independently
of its replaceable Core. Observation fault injection lives only in that harness;
production has no Node observation callback. Existing queue registration-loss
assertions, public identity-save recovery and chat/tool reconnect checks pass
through this boundary. Browser prerequisites were built before qualification;
missing generated assets and a missing audio executable were fixture setup
failures, not product regressions. The resource-lifetime fixture now runs a frozen
controlled native shell pipeline instead of mocking a removed Node subprocess.

The native MCP receipt tests replace the retired Node MCP leaf mocks. Controlled
HTTP and MCP peers verify selected-generation pinning, stale-handle refresh,
missing-source isolation, configured discovery order, lease retention through
acknowledgement, exact raw results and timeout facts, the original Songya request
key, and prepared search fallback requests/results. Reobserving each accepted
receipt does not dispatch another call; final acknowledgement releases its lease.

The remaining job-service, execution-host and clear-context fixtures now exercise
real frozen processes through the retained native owner. The last obsolete Node
image-process mock is removed. Separate native tests hold an uninterruptible
process below its real receipt registry and preserve the exact late image success,
shutdown display warning, source-bound failure, queued successor and pending-stop
replacement contracts. Public process-cancellation checks preserve uncertainty;
they do not pretend an interrupted OS process returned a successful image.

This qualification exposed a live-run timer bug: explicit flush, split and retry
left the preceding batch timer active. A new batch could publish early, and an
already-fired stale callback could take over its replacement. Native virtual-time
regressions cover both races. The immutable TS lifecycle capture is unchanged.
Independent scenarios have individual tests and complete original-order coverage.
The two split scenarios now compare every original snapshot, event, saved record,
file mode and Markdown byte in `live_split_predecessor_test.go` under Go's paused
clock. Their exact atomic publication counts remain 2, 4 and 5. Vitest cannot
freeze the native batch timer during IPC, so these clock-sensitive comparisons
run beside the actual native owner rather than accepting variable write counts.

Lifecycle recovery also preserves activity publication identity. A lost terminal
acknowledgement no longer produces a second automation event, and replaying an
already-saved stream emission still publishes its pending activity. This uses the
existing acknowledged activity publisher, with bounded opaque identities and
deduplication state released after retained completion. The remaining automation
bridge recognizes an existing outbox identity before importing replacement stream
metadata, preserving the originally accepted event. Native and bridge regressions
reproduce the failures before the fixes. This does not transfer the M5.1 runtime.

Remaining caller recovery checks use the same native pool with controlled local
MCP peers. They cover permission changes during initial discovery and real
reconnection, source loss after accepted results, confirmed external stops,
retained generations, and one chat continuation after a disk restart. Direct
callers and job controls use real held image/shell processes for resource leases,
Core replacement, cancellation and saved results. Separate native checks preserve
the predecessor's exact late-success outcomes from uninterruptible providers.
Active and physically archived conversation deletion now verifies native queue
cancellation, settlement before unlink, stale-write rejection and late callbacks;
the public external-cancellation repair test remains in the caller suite.

Remaining TS domain clients prepare each request once and use native
acknowledgements for observation updates. Preparing a guarded request no longer
copies unrelated retained invocations, and result bodies are not sent back as
observation metadata. The original positive guards, publication continuations,
special values and lost-reply assertions still pass. The inspector's complete
5,100-event eviction assertion now runs at the native history owner; the TS
integration keeps its saved-context, job and phase checks at the original deadline.

Pure interpretation now calls Core's existing definition engine directly. Its
original recovery/hash assertions pass after moving fault injection to the real
Core boundary. The structured execution collector seeds and reads the retained
runtime and observes native transport; all 23 original step/branch/loop/permission
assertions pass without the Node runner or callback transaction store.

The replaced public run/queue route modules and Node supervisor tests are removed
after native coverage. All 12 independent canonical queue captures compare exact
work, run, step and event records. Assembled supervisor checks cover concurrent
starts, explicit work while an agent is busy, inert legacy cron metadata, honest
startup failure, automatic recovery of the same supervisor, unavailable canonical
storage and explicit shutdown without discarding accepted records.

The development launcher starts the native execution role independently and keeps
it alive until legacy and Core have stopped. Production templates add
`clara-execution.service` in the existing toolbox environment, ordered before Core
and legacy at startup and after them at shutdown. A Core-only restart leaves that
unit alone. Native registration retries after opening the private legacy callback
listener. All three matching templates are installed in production; the release
below records the handover.

Playbook draining now uses the native queue's existing control path. It freezes
new public roots after in-flight batch admission, completes accepted runs and
their later child calls, and then stops the claimer. Cancelling a drain waiter
does not cancel the work. Remaining action frames, active guards and unavailable
observations prevent a false completed drain. Legacy shutdown keeps tool admission
and private callbacks available through that stage; its existing connection
cleanup deadline starts afterwards. Native execution SIGTERM asks the same queue
to drain before closing physical admission. Core-only replacement still detaches.

That boundary now includes accepted chats and tools that have not launched their
playbook yet. The original regression stopped an idle queue while a chat's model
request was accepted; the later playbook tool then stranded. Drain now checks the
existing live-run owner, every observed job profile, the JobHost's actual active
handles/discovery, native agent work and retained tool continuations. It rechecks
canonical work and parents under the same admission barrier before stopping the
dispatcher. No second work counter, dispatcher or resource manager was added.

New chat, queued-message, steer and generation admissions respect that boundary;
accepted children remain runnable. Existing legacy queue/retry callers carry the
native 503 result rather than reclassifying admission rejection as a storage
outage. Chat and playbook HTTP streams release their admission lock after the
registration, then keep delivering useful output while new roots are frozen.
Controlled model/tool/playbook checks and streaming-viewer checks exercise the
actual native owners. The job-inventory check also preserves healthy-profile
reads while a known profile is unavailable, then recovers the original records.

Actual two-process, empty-PATH checks cover Core SIGKILL during an accepted shell
and model request, and native execution SIGTERM before later tool, model and
nested-playbook calls. They retain the original outputs and execute each effect
once. A regression also reproduced a receipt leak when `toolResult` rejects a
returned plain-text value. Terminal cleanup now acknowledges that known outcome;
uncertain action trees remain retained. Both caught and uncaught failures pass.

The direct runtime also carries the existing directory and metadata inventory
across native writer replacement. Core retains its positive guard, and the native
observation host mirrors it across Core replacement. The production entry and
disposable fixture bind the same restore/delta/acknowledgement exchange before
serving runtime calls. There is no new stored format, journal or second writer.
A real-process regression kills the writer, makes its known directory unavailable,
and verifies that the replacement refuses empty bootstrap. Restoring that directory
recovers the original result without repeating inference or file effects. Further
checks cover lost inventory acknowledgements without repeated allocation, missing
known records, healthy unrelated reads and recovery of the original identity.

Two assembled regressions reproduced lifecycle gaps before their corrections.
Queue publications now finish retaining and acknowledging through the live
execution observer before Core detaches it. A completed manual invocation waits
for its own admission guard to release, allowing the next invocation to start
without an obsolete running conflict. The same tests pass after the corrections;
assembled host/startup/launcher checks also pass without stranded receipts.

Generation tests use a frozen inert Python pipeline calling only their local
controlled image backend, rather than mocking a removed Node process callback.
Selected checks cover editable recipes/scripts, queued cancellation, permissions
and native model selection. Interruption observation now targets native transport;
test traces retain only their explicit assertions instead of accumulating full
application snapshots. The complete 79-case controlled identity/image/video suite
passes with the normal chat-context prerequisite available. This is assembled
application coverage. Separate real-process qualification now exercises the
unchanged bundled identity, reference, image and video workflows with Node absent
from PATH. Only Python is exposed for the inert external image pipeline; video
uses an independent controlled HTTP backend. Each workflow checks its actual
native result and single provider dispatch. Reference planning also checks its
nested identity run's durable completion. Existing control-boundary deadlines
remain unchanged.

All 17 original public-tool JavaScript compatibility assertions now read the sole
native runtime and observe its actual transport. They preserve module/helper
loading, environment and working directories, concurrent and unawaited helpers,
original exceptions, all 260 console lines, lazy foreach preparation, and exact
writes/results across Core SIGKILL. The disposable application entry restores an
already-running native queue on replacement, matching production startup. Its
process-loss regression no longer needs a manual queue-start call.

Reference-selection completions now use the existing native response transport
inside the retained physical lifetime, with unchanged request parameters and no
automatic retries. Activity derives from those same handles and includes declared
remaining service activity. Controlled HTTP checks preserve raw completions,
provider status/body, cancellation causes and late outcomes. The real Node-free
workflow now replaces Core again during an accepted selector model request and
retains its original result without another inference request.

JSON diagnostics use a shared native formatter around the standard decoder,
including UTF-16 positions, original previews and line endings. The 117 captured
Node diagnostics and the original interpretation syntax cases compare exact
messages; a separate deterministic 19,758-case comparison also passed. Pure
formatting no longer allocates physical calls or receipts. Editable JavaScript,
structured failures and native tools use the same formatter. Source-repair and
Core-loss checks retain the original typed diagnostic rather than reread repairs.

Legacy presence timestamps now use the existing Go-hosted JavaScript date parser,
the deployed ICU comparator already used by workspace listings and generation,
and the calendar owner's clock-overlap policy. Independent Node captures include
99 date spellings/inputs per timezone, retained values, Unicode ordering, UTC and
Athens daylight-saving transitions. Node presence callers share this codec;
context assembly and physical requests no longer delegate it to Node. The
Node-free workflow also reads an original legacy presence record.

Video backend cleanup's DELETE transport now runs in the retained native role.
It preserves the original status and cancels unused response bodies; canonical
cleanup and acknowledgement remain with the existing media owner. Controlled
native HTTP tests cover accepted/rejected/missing statuses, cancellation, stable
receipts and observation without repeating DELETE. Recovery fault injection for
native acknowledgements lives only in the disposable test harness.

Physical-owner replacement now rebinds the existing queue observer. A settled
run remains readable and fresh work executes through the new owner. When a live
VM is lost, the supervisor does not evaluate its source again: it preserves
confirmed outputs and terminal outcomes, records interruption in the existing
canonical run and work item, and continues unrelated queued work. Replaying that
local reconciliation allocates no further revision or error event. Actual process
checks kill the owner during an accepted selector request after two Core
replacements, retain completed helper output, refuse missing known storage and
prove fresh execution without repeating the original file effects or inference.

Reconciliation finishes existing viewers and mirrors the original replay into
the replacement lifetime. Success, cancellation and error retain their original
generation, saved events and expiry. An already-delivered terminal event is not
appended again. A newer stream registration rejects stale recovery without being
overwritten or falsely acknowledged as recovered. Drain checks also require the
canonical queue to be settled and the last pump to have succeeded.

History retention assertions now use the sole native runtime writer; the unused
Node history-cleanup lifecycle is removed. Mobile verification directly uses the
existing paired-device/auth facade without initializing playbook execution
storage. The dead manual/store/runner graph has now been retired: 25 files and 3,185 lines
removed, including the independent Node writer, callback transactions, guards,
streams and manual admission.

The six runtime integration scenarios now use actual native registration and the
single canonical writer. They preserve shell and JavaScript/module outputs,
literal arguments/environment, model-token continuity through Core loss,
pre-abort/user/shutdown cancellation, frozen loop inputs and exact JSON diagnostics.
The former data-worker-loss scenario now kills replaceable Core while the sole
native writer/VM/guard survives; physical-host loss has its separate conservative
interruption and no-replay process proof.

Coverage retirement mapping:

- `app-store.test.ts` and runtime-files storage/durability tests: 24 independent
  predecessor scenarios (1,104 operations and exact canonical files), native
  durability/restart/inventory tests and native operation-batch publication tests.
- Runtime-files retention and partial-update/pagination regressions: direct native
  predecessor assertions in `retention_predecessor_test.go` and
  `store_predecessor_test.go`, including all seven retention scenarios and
  nonfinite limits/cursors. Existing native reference tests retain missing-root,
  queue/run/step metadata, healthy-work isolation and deletion guards.
- Manual/queue admission and interrupted output publication: native manual
  admission fixtures, HTTP/queue tests, retained batch/lost-ACK contracts and
  actual Core/physical-owner process-loss scenarios.
- Old physical playbook effect tests and playbook-tool waiter tests: native exact
  terminal outcomes, saved-output cancellation race, pre-abort, accepted admission
  loss, user versus shutdown cancellation and a 301-second virtual-time wait.
- Guard/stream adapters: original native interpretation/stream captures, native
  replay/expiry and queue guard tests, and actual native HTTP subscription checks.
  The removed Node listener/controller callbacks have no production caller.
- Public image/video/playbook tools, copied-source recovery, workflow image
  delivery and media-reference readers now exercise inert editable definitions,
  native canonical records and controlled MCP rather than the removed TS effect.
  The remaining independent device/audio leaf assertions remain in their tests.

The rejected-request replay regression also proves that a failed registration
cannot poison the local cache and prevent replay of the original accepted result.

Completed native invocation receipts now discard their execution cursor,
preparation, runtime snapshots and settled publication bookkeeping after all
confirmed action receipts are acknowledged. The original request binding and
terminal result remain in that same receipt. Replaying after live expiry returns
the accepted completion without evaluating changed source or adding events;
another request cannot reuse its identity. An uncertain action tree keeps its
original cursor and physical receipts. Canonical outputs and history are unchanged.

The final predecessor, isolation, holistic and simplification reviews found no
further issues on the unchanged integrated tree `f90d4d9b`. The normal commit hook
passed all native race/vet/filesystem checks, types, lint, documentation and build,
3,322 application tests (two existing skips), and 166 browser tests (one existing
skip). The runtime release and cleanup are recorded below.

## Native lighting required by editable workflows

The customized LED playbook calls `control_lighting`, so M4's Node-free exit
includes that boundary. The retained native execution provider now composes the
existing lighting library and controller directly. Node no longer owns lighting
playback, startup cancellation, saved-program publication or shutdown. The old
lighting adapter, stdio executable and build entry are removed.

Native predecessor checks preserve fragmented OpenRGB traffic, fan isolation,
command order, stop/shutdown, accepted playback, saved bytes, positive file guards,
SDK failures and exclusive physical ownership. Core checks cover the public tool
surface, the actual customized JavaScript with Node unavailable, a static write
accepted once, and an unchanged heartbeat timeline across Core replacement.
The immediate-tool cancellation boundary now distinguishes owner detachment and
shutdown from user cancellation; controlled hardware-startup tests fail without
that correction and pass with it.

Retired Node-worker transport tests are replaced at the surviving owner boundary:
there is no separate lighting calculation worker to kill or reconnect. Full
physical-host loss still follows the existing uncertain-outcome reconciliation;
a fresh host does not blindly replay hardware commands or lost JavaScript heaps.
These checks do not complete unrelated M5 sound or breathing orchestration.

## Production release

Runtime `5a13d838` was built, deployed and verified with matching native artifacts
and service templates. Retained execution, Core and the remaining Node callbacks
start in their declared order after accepted work drains. The host and execution
toolbox require ICU 78 runtime libraries; older ICU libraries can coexist.

Brief verification covered native queue ownership, authenticated health and
served assets. Public manual and queued admissions ran an editable JavaScript
playbook and its native module helper without model/provider or hardware calls.
Canonical publication and the expected file effects were verified. Customized
workflows, memory source records and unrelated work were preserved. Task cleanup
is complete.

M4.5 and M4's execution handoff are complete. M5's remaining application/device
services and M6/M7's remaining work stay open. This later documentation record
does not require another restart of the verified runtime revision.
