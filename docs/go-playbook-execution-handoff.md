# M4.1 playbook execution handoff

Actual TS predecessor: `0f30d6c1c16c2bb7eb8f4d83d64691bff7548547`.
M4.1 remains in progress and has not been integrated into main or deployed.

The callback/data boundary is committed at `9d9115f2`. Its normal gate passed
3,629 application tests, 164 browser tests and native race/vet/filesystem,
types, lint, documentation and build checks. This is an intermediate qualified
dependency for M4.2, not completion of either milestone. Legacy execution modules
remain only for tests whose assertions still need native ports.

M4.2 has subsequently proved that retaining the whole helper through the existing
registered process owner preserves its local append across Core loss. That source
has not yet been consumed here. A separate actual application probe confirmed
that a write directly in the root `playbook.js` can repeat when Core re-evaluates
it. M4.2 is addressing the root VM lifetime through the same physical owner.
Helper recovery does not establish root-script recovery. Final qualification and
deployment require both corrections, test retirement and the combined reviews.

The first full gate found another outstanding lifetime boundary: selected-agent
inference moved into Core, so replacing Core during an in-flight model request
interrupts work that the predecessor's physical host kept alive. Three existing
application tests exposed that gap. The corrected candidate keeps each physical
Go response request in the existing provider receipt and resumes the Go loop from
its latest prepared round. The original request/result, child-effect and
MCP-generation assertions now pass unchanged. All 26 application checks across
five suites pass, including actual Core loss after the first prompt token and
between rounds with missing provider tool IDs. The original inference is not
resent, delivered tokens are not duplicated and both distinct tool effects occur
once. A separate observer-failure check verifies that cancellation drains the
request and retains its receipt for acknowledgement. Full integrated
qualification remains outstanding.

## Existing owners and migration boundary

The existing playbook package owns the execution cursor, branches/loops, run and
step records, admission plans, queue policy, nested identity, checkpoint policy
and recovery. Its frozen fixtures retain their original recorded provenance.
Go Core already owns model/provider loops, tool jobs, process/MCP owners, media
publication, host-wide leases and authenticated public connection admission.
M4.1 composes these owners rather than translating those policies again.

| Current caller                              | Remaining host responsibility                                            | M4.1 treatment                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `manual-runs.ts` and run routes             | Live registration, cancellation, SSE replay                              | Move run lifetime, stream state and exact cancellation into Go; preserve public contracts                                     |
| `queue-worker.ts`                           | Claims and pumps accepted queue work                                     | Keep the existing sole queue supervisor until M4.5; dispatch its accepted execution through the native host                   |
| `runner.ts`                                 | Resume preparation, event publication, terminal settlement               | Use existing canonical run/step events and retained publication; preserve the acknowledgement boundary                        |
| `execution-engine.ts`                       | Model route, MCP scope, workspace, skill setup                           | Compose existing native preparation, response and lease owners                                                                |
| `execution-driver.ts` and `step-control.ts` | Concurrent calls, event acknowledgement, active-time budgets and drain   | Drive the existing cursor in Go; pause the same timeout during agent admission and wait for accepted work during cancellation |
| `execution-actions.ts`                      | Prompt, condition, shell, tool, MAGI and orchestrator dispatch           | Reuse existing native tools, model and process execution with the original invocation identities and permissions              |
| `orchestrator-runner.ts` helpers            | Callback preparation, checkpoints, accepted outcomes, media/nested calls | Native data callbacks bound to the registered run; retain only JavaScript evaluation as the M4.2 physical adapter             |
| `nested-playbook.ts`                        | Starts and waits for the canonical child                                 | Preserve native nested preparation, parent linkage and coordinator exemptions                                                 |
| `runtime-files` and `durable-run-state.ts`  | Single-writer client, opaque recovery data, checkpoint transport         | Preserve one authoritative owner and existing file formats; do not open a second native writer beside the worker              |
| `live-run-streams.ts` and live views        | Volatile event/token buffers, listeners, expiry and abort handles        | Move state and production into the native lifetime; disconnect remains distinct from explicit cancellation                    |

Runtime-file transactions can span multiple client calls. Each handle has opaque
owner/inventory observations and unpublished operations retained by its caller.
Any host transfer must carry those guards and pending results, not create another
writer or interpret a missing known directory as an empty runtime.

Advancing past a completion event acknowledges its canonical publication. An
accepted action must not repeat if a transition, checkpoint or event save fails.
Cancellation must drain real effects and retain useful outputs before retiring
resources; cancellation of an old run must not select a replacement run.

## Remaining milestone boundaries

M4.2 replaces actual JavaScript evaluation. Native actions already consume its qualified Go-hosted
runtime library; the old Node evaluator remains only for tests awaiting migration.
Physical commands still use the existing registered process owner. The shared
boundary preserves script path, CWD, environment, stdout, exit status,
cancellation and stable helper invocation identities. Consume only qualified
committed dependencies; final application retirement and qualification remain open.

Bundled helper source rewrites remain M4.3; full generation recipe/provider
orchestration remains M4.4; the final queue/supervisor cutover remains M4.5.

## Evidence and outstanding work

The pinned TS baseline passes 109 tests across eight predecessor, driver, runner,
queue, nested, orchestrator and runtime-file suites.

Script command preparation now uses the existing native interpreter. Eleven
cases captured by extracting and running the pinned TS `executeRun` and
`shellQuote` functions compare paths, interpreter selection, quoting, environment
precedence, CWD and timeout values. At that preparation boundary, 109
predecessor/caller checks passed. The larger candidate still needs its complete
predecessor and application qualification.

The native cursor driver now has active-time controls, canonical event
acknowledgement, parallel failure drain and cancellation settlement. Recovery
uses the execution owner's lifetime, so cancelling a run does not cancel saving
its accepted output. Call checkpoint scopes remain available when a composite
timeout retires the cursor frame before a physical effect returns. The queue's
runner adapter now registers a native invocation using this driver and its control. The latest
focused race checks pass, including accepted output returned after cancellation,
blocked checkpoint publication and a composite timeout.

Canonical record publication uses the existing `JobProviderCalls` retainer
and the sole runtime-files worker through a finite data-only adapter. Stable
publication identities and retained receipts prevent a lost reply from appending
an event again. Core supplies the operations and lifecycle decisions; the adapter
does not admit runs, dispatch callbacks or create another writer. Its native
lost-reply checks and tests using the actual storage adapter pass. The application
runner now uses this bridge without opening another runtime-files writer.

The registered native canonical pump now composes that data bridge, native replay
and the cursor. It retains each original data intent and raw reply before retiring
its receipt; a pending operation cannot be replaced by an unrelated bootstrap
read. Seven traces captured from the pinned TS `pumpRun` compare lifecycle calls,
arguments, SSE output, scope, cancellation and shutdown. Tests with the actual
single runtime-files owner and `RunExecution` prove saved completion precedes
child acknowledgement, a lost reply does not duplicate the event, and Core
replacement settles the original data receipt before continuing.

The real Node queue adapter now forwards runs and cancellation to Core. Native
actions compose model, shell, tool, script and helper execution with the qualified
Go JavaScript runtime. Module stdout/stderr have the existing 8 MiB safeguard;
exact process requests retain argv, bytes, environment, flags and receipts through
the existing physical owner. The helper boundary preserves cached empty strings,
lazy preparation, undefined versus null, exit codes and recoverable failure intent.

Focused native race checks exercise the registered route with the actual store,
HTTP model, native tool jobs and JavaScript helpers. A real Node-to-Core integration
test executes native shell and JavaScript child processes, checks receipt retirement,
and restores completed replay after replacing Core. Separate application checks
cover pre-aborted runs, cancellation during JavaScript and shutdown's resumable
canonical status. These checks do not qualify the full candidate: remaining caller
retirement, active-run process loss and control-budget recovery, nested/coordinator
and media cases, all four reviews and the normal release gates are still required.

Active-run recovery now retains the cursor, active call identities, remaining
control budgets and pending event sequence inside the existing invocation
observation. Accepted canonical publications use that same sequence on recovery.
Runtime race checks cover retained loop sources and branches, pending completion,
paused budgets and late outcomes after a parent timeout. Application qualification
is still in progress. The first Core race run exposed concurrent root-frame
identity reads; actions now capture immutable identities. Subsequent focused race
checks passed after correction, including registered nested execution. An actual
application check kills Core while a JavaScript helper waits for a physical shell
child, changes the source file and restores Core: the original loop source and
both accepted effects survive, without duplicate canonical start/completion/end.

Native tool-produced playbooks now resolve their canonical parent through the
same retained data bridge and share the registered nested-run owner with
JavaScript helpers. Go retains the queue-versus-nested decision, original tool
identity, selected settings/scope and coordinator parent. The Node
`toolPlaybookEffect` routing branch is removed; only the existing no-parent manual
queue adapter remains for M4.5. Focused native race checks pass for explicit and
implicit parents, exact inputs/context, canonical child/tool linkage, accepted
replay and guard retirement after tool settlement. Full application resource,
cancellation and process-loss checks still need rerunning on this routing change.

The updated application candidate passed all 78 checks across 11 affected files,
including native nested resource/cancellation and Core-loss paths. Native combined
callback/tool race checks also passed. Later storage and stream recovery fixes
need qualification on the same candidate before release. Known storage outages
inside a prepared helper now wait for the original operation to recover without
restarting its surrounding script body; a real catalog-directory outage and
restoration test verifies that boundary.

A definite data-operation rejection is retained before acknowledgement, then
published as the canonical run failure. It no longer blocks that publication
behind its own failed receipt. Missing-output and Core-loss-before-failure-ACK
checks pass without dispatching execution; unavailable and uncertain outcomes
remain retained. Original runner lifecycle, resume and privacy assertions now
live in native pump tests and captured predecessor traces, with a small test
suite for the remaining transport adapter. Deterministic execution families are
being moved to the actual registered native runner with their assertions intact;
their newest application wiring still awaits validation.

Playbook-agent exchanges now use Core's native response loop, context owners and
tool host. The selected runtime, authored temperature, reasoning, permissions,
workspace and MCP generation stay with the invocation. Preparation is distinct
from dispatched inference, so unavailable local context can recover without
becoming an uncertain external request. The existing model receipt retains the
returned answer before local publication. Immediate child receipts and selected
connections remain in that same opaque invocation until canonical acknowledgement.

The Node `tool-agent-effect.ts` adapter is removed. Its three mocked lifecycle
cases moved to native checks for partial connection preparation, cancellation
and child acknowledgement repair. The existing real model/file and selected-MCP
tests now exercise the actual native invocation API, including replay and release
after acknowledgement. These four browser-free adapter/integration tests pass,
as do native model/recovery race checks and the affected foreground/context checks.
The latter caught a dropped user prompt in context selection; both callers now
share the same restoration of unchanged-message patches. Real MCP coverage also
caught inherited parent publication flags preventing child receipt retirement;
child jobs now settle their own canonical receipts.

Playbook replay and its public source now live in Core. Go owns the existing
1,000-event FIFO, 8,192 UTF-16-unit token tails, loop-specific token identities,
Map insertion order, truncation and reconnect cursors. Public playbook WebSocket
subscriptions watch that native replay directly. Node supplies the canonical run
record and opaque replacement observations; it retains physical legacy SSE and
abort-signal forwarding. Native snapshots update those physical connections
without a second replay calculation. Its playbook stream producer
and manual replay decisions are removed. Physical audio meter sources remain.

The native expiry timer retires only its matching registration. Existing opaque
observations restore replay and the remaining expiry budget after Core loss,
including runs that receive no further stream reads. A lost mutation reply uses
the same command identity. Viewer cancellation does not cancel execution. Manual
SSE subscriptions also close when a run finishes without a separate terminal event.
Native execution waits for the exact replay snapshot to reach the surviving
transport before advancing its cursor or final completion. Temporary callback
failure retries that same snapshot; Core loss retains the pending publication.
Tests cover finish loss before acceptance and after acceptance, followed by
replacement and another lost acknowledgement, without repeating execution or
canonical events.

Nine fixtures captured through the actual pinned TS stream, manual SSE replay and
public source compare ordering, truncation, token snapshots, completion and
cancellation. Native race checks cover process replacement, expiry, stale
registration, replay gaps and live subscription lifetime. The affected Node
candidate passed 130 checks across 14 files, including the original 109 predecessor
and caller checks. These are focused checks, not full-release qualification.

Final driver/action test retirement, all four complete integrated review rounds,
normal gates, coordinated release, live proof and task cleanup remain required.

## Native test retirement

The original TS sources remain pinned at the predecessor above. Meaningful
assertions move to the actual native boundary before their old tests are removed:

| Retired TS coverage                                                                                                 | Native coverage                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Execution predecessor control flow and capability calls                                                             | `execution_predecessor_test.go` compares all 23 frozen event traces; `playbook_predecessor_calls_test.go` separately compares exact calls through native preparation, actual shell processes and controlled HTTP models.              |
| Driver publication, structured result/intent recovery, parallel drain, cancellation and equivalent iteration limits | `execution_host_test.go`; existing pump/replay tests cover accepted canonical writes and lost replies. The embedded cursor no longer has the old calculation-worker transport.                                                        |
| Tool publish/abandon acknowledgement                                                                                | `playbook_publication_test.go` dispatches a real native file read and verifies its receipt survives until canonical publication.                                                                                                      |
| Real worker replacement, completed shell effect and retained run guard                                              | `playbook-execution-runtime.test.ts` kills the actual data worker after the first completion, confirms its replacement PID, preserves saved records and the active guard, and checks both downstream outputs and one physical append. |
| Whole-definition permission preflight                                                                               | `playbook_authorization_test.go` applies all 22 existing TS policy captures through native execution preparation, before model/MCP admission.                                                                                         |
| Scoped resume, restored output versus durable marker, shell-banner interruption and missing/damaged checkpoints     | `playbook_resume_test.go` uses actual native actions and disposable processes, preserving retained checkpoint contents and preventing effect replay.                                                                                  |

These focused ports passed with race checks where applicable. The original TS
helper-output-after-cleanup case now runs through the qualified physical VM and
module helper in `playbook_helper_cleanup_test.go`: one append, retained JSON
output, deleted working directory, interrupted canonical completion, then replay
and checkpoint deletion. The old engine resume test is retired. These latest
ports still need the final integrated gate. The absent required checkpoint exposed an error-classification
regression: the native script wrapped every initial read error as transient
storage failure. It now preserves the original typed read error, matching the TS
read boundary, so the run reports the repair without dispatching its script.
Pending writes continue using their existing recovery loop.

The holistic permission check also exposed missing whole-definition authorization:
the native entry checked individual actions but did not run the existing
`authorize-playbook` policy before execution. Preparation now uses that policy
before target/model/MCP setup, including execution-user restrictions and forbidden
steps in unselected branches. Per-action authorization remains in place.

Structured tool steps also retain the predecessor's separate invocation ID,
`runId:loopPath:stepId`, alongside the registry's `runId:loopPath/stepId` call
identity. The execution exposure copies that context per call; concurrent steps
cannot replace each other's identity. A native registry-context regression covers
the root step and two parallel loop iterations. Helper identities keep their
existing slash form. This follow-up still needs the final integrated gate.

Playbook tool calls also reuse the existing registry's MCP alias resolution before
native dispatch. Structured steps keep the requested name in their stream and
the canonical name in their publication receipt. Model-facing discovery remains
canonical, and `toolResult()` remains restricted to builtins. Native race checks
cover both structured and JavaScript calls, canonical permission denial,
ambiguous aliases and unknown names. They also preserve typed JSON arguments,
current/sibling work-directory placeholders, literal environment placeholders,
and authorization changes before dispatch. The old shell/tool step tests are
retired after these ports pass. An actual disposable shell/Core replacement test
retains accepted output and completes canonical publication with one append.
The remaining data-adapter recovery tests use the existing interpretation and
registry APIs directly. These follow-ups still require integrated qualification.

Model tool IDs retain the predecessor's step, loop and helper prefix even when
several exchanges return the same provider ID. An actual native run checks six
prefixed registry contexts and six independent file appends. Initial helper
authorization also precedes its dispatch marker, so a refused call leaves no
false uncertain intent. `toolResult()` preserves its original structured-result
diagnostic for unsupported tools.

The old model-loop tests have native ports for five reasoning-effort values,
conditional working-directory guidance without a changing clock, MCP discovery
through malformed-argument repair, a three-megabyte durable result within the
original request budget, round limits, provider errors, reasoning repetition and
waiting for tool completion. Existing native request/recovery checks retain
accepted child effects across Core replacement. The old monolithic loop-worker
boundary no longer exists. Its implementation remains until the final legacy
JavaScript caller is retired; these ports do not establish release completion.

## Callback interface coordination

The standalone M4.2 engine was qualified at `01c7265f`; retained physical VM and
module-helper integration is qualified at `cd54c418`, including descendant-session
cleanup scoped to helpers. Final M4.2 retirement and reviews remain open.
It provides a per-script `Run` with filename, directory, CWD, mutable env,
playbook identity, console output and a native callback. Each callback carries a
synchronously allocated `call:N` and method. A lazy preparation callback supplies
ordered UTF-16 arguments, the current environment and absent-value paths relative
to the arguments only after the native checkpoint/cache decision. Only committed,
qualified dependency changes are consumed; changes found during subsequent review
need their own qualification before integration.
The actual top body uses application-root CWD, while `__dirname` uses the
definition directory even for a nested script file. Child script processes use
their prepared CWD; `playbook.cwd` remains the work directory.

One script-wide call counter covers all checkpointed helpers; concurrent helpers
allocate before promises launch, independent of reply order. Console/module/file
operations do not consume helper IDs. The native owner tracks the last completed
helper output; the JavaScript function return is ignored as before.

Prompt/MAGI context crosses the boundary as `Object.entries` in enumeration order:
strings remain strings, other values undergo their own `JSON.stringify`, and
undefined stays distinct from null. Serializing the entire context first would
incorrectly invoke its own `toJSON` and change template replacement. The engine
will carry explicit context entries and absent-value metadata. Native Go derives
auth/profile/CWD/parents from its registered run, never from callback env values.
