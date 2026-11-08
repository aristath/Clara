# M4.1 playbook execution handoff

Actual TS predecessor: `0f30d6c1c16c2bb7eb8f4d83d64691bff7548547`.

M4.1 remains pending final integrated review, main integration and deployment.
The latest qualified callback/parity commit is `6dbe445c`, on the qualified
physical-VM dependency `cd54c418`. Its normal gate passed 3,578 application tests,
164 browser tests and all native race/vet/filesystem, types, lint, documentation
and build checks. These intermediate commits do not complete either milestone.

M4.2's final retirement dependency is being qualified separately. Its focused
application ports cover the remaining identity/video/VM assertions before
removing the old Node evaluator and its closed execution graph. Only qualified
committed dependencies are consumed here. The SSE visibility correction described
below has focused checks but still needs the final combined gate.

## Ownership after the callback handoff

| Boundary                                                         | Owner and remaining adapter                                                                                                                                                                               |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registered run lifetime, identity and cancellation               | Go Core `playbook_execution.go`; `runner.ts` registers the invocation and transports physical delivery/abort handles.                                                                                     |
| Cursor, branches, loops, step controls and canonical formats     | Existing `packages/playbook-runtime`; Core composes its `RunExecution` through `playbook_actions.go`.                                                                                                     |
| Model, shell, tool, MAGI, JavaScript, nested and media callbacks | Go Core `playbook_actions.go`, `playbook_script.go`, `playbook_model.go`, `playbook_nested.go` and `playbook_media.go`, reusing existing domain owners.                                                   |
| Model/tool continuation, preparation and leases                  | Existing response, conversation, MCP and tool-job owners. Playbook physical model requests survive separately from replaceable Core observers.                                                            |
| Canonical runtime records                                        | The existing sole runtime-files worker. A finite `JobProviderCalls` data adapter applies Core-supplied operations and retains raw results until acknowledged. No second runtime writer is opened in Core. |
| JavaScript VM and module helper lifetime                         | The same Core executable exposes its existing private JavaScript utilities through the retained physical process owner. M4.2 owns language/module compatibility and final evaluator retirement.           |
| Run events, replay, token buffers, expiry and cancellation state | Go Core `playbook_stream.go`; the remaining Node adapter holds connections, listeners and opaque replacement observations.                                                                                |
| Public live subscriptions                                        | Go Core `live_socket.go`, including run/profile visibility before event delivery. The retained SSE route applies the same existing visibility contract.                                                   |
| Manual admission and queue supervision                           | The existing Node queue/supervisor remains the sole owner until M4.5. Accepted work executes through the registered Go runner.                                                                            |
| Full image/video provider orchestration                          | M4.4. Current physical providers remain behind retained outcomes; native callback/publication ownership does not create another provider or regenerate accepted work.                                     |

The predecessor executor, driver, action handlers, Node VM runner and model-loop
modules are a closed graph used only by the remaining predecessor tests. Their
removal depends on the qualified M4.2 test-port/retirement commit; their presence
in an earlier qualified commit is not an application fallback.

## Identities and permissions

One registered invocation retains its original user, execution host, run, stream
and request. Reconnection does not allocate another invocation. Cancellation
addresses that exact lifetime; disconnecting a browser only removes observation.
A stale cancellation cannot select a replacement run.

Structured tool context IDs preserve `runId:loopPath:stepId`, while registry call
IDs preserve `runId:loopPath/stepId`. Each exposure copies its context, so parallel
steps cannot overwrite another call's identity. Model tool IDs also retain the
original step, loop and JavaScript helper prefix when different requests return
the same provider ID.

Whole-definition authorization uses the existing native policy before model/MCP
preparation, including execution-user restrictions and forbidden unselected
branches. Per-action authorization remains in place. Shell and tool authorization
is rechecked after workspace preparation. Initial helper authorization precedes
its dispatch marker, preventing a refused call from retaining a false uncertain
intent.

Playbook MCP aliases reuse the existing registry's builtin and MCP resolver.
Requested names remain in structured stream formatting; canonical names remain
in publication receipts and their acknowledgements. Model-facing discovery stays
canonical. `toolResult()` remains builtin-only and preserves its original
structured-result diagnostic.

Manual SSE reads now apply the existing run-visibility policy before opening a
stream. They retain the authorized run ID instead of selecting active work again.
Foreign, mismatched and absent runs remain hidden; shared, owned and initiated
runs retain access. Receipt absence remains JSON null and stream absence remains
HTTP 204. The unused by-playbook stream wrapper is removed. The native socket
reuses its existing visibility helper.

## Durability and recovery

Canonical run, step, output, checkpoint, queue and receipt formats are unchanged.
There is no migration journal, serialized VM heap, extra store or second resource
manager. Existing opaque host observations retain pending operations and accepted
results across replacement. Missing or unreadable known storage never becomes an
authoritative empty result.

Core retains the original canonical data operation and raw reply before retiring
its physical receipt. Local publication failure retries that operation; it does
not repeat an accepted shell, tool, model or provider effect. Advancing the cursor
acknowledges its durable consumer. Composite timeout and cancellation drain
accepted child work before retiring its resources.

The physical Go response request remains alive when Core is replaced. The native
loop resumes its prepared round, original progress and call IDs, preserving
partial tokens and accepted child results without resending inference. This is
the playbook/selected-runtime boundary; foreground chat's independent model
lifetime is documented in the chat handoff.

The root JavaScript VM and module helper also remain in the physical owner.
Actual process-loss tests separately cover root-local state, root filesystem
writes, helper effects, callback results and cancellation. Module helpers own
their descendant sessions; generic process, PTY and deliberately detached process
semantics retain their existing defaults.

M4.2's final dependency additionally addresses interruption between saving a
helper intent and retaining prepared arguments. The original callback frame is
retained before the intent, allowing the live VM to resume that same call.
A legacy checkpoint intent without its original retained frame remains uncertain
and is never blindly repeated. Preparation failures preserve the original caught
JavaScript exception without coercing its custom `toString()` outside the VM.
These final corrections still require qualified integration here.

Initial checkpoint reads preserve the original typed error. A required absent or
damaged checkpoint therefore reports repair without dispatching the script;
pending writes continue through their existing recovery mechanism. One helper
call counter supplies stable `call:N` keys independent of promise completion
order. Cached helper output remains replayable after its working directory is
removed and until canonical completion is acknowledged.

## Predecessor and recovery evidence

Pinned fixtures retain their original TS provenance and canonical expectations.
Disposable stores and controlled providers avoid shadow-executing real effects.

| Contract                                              | Meaningful native coverage                                                                                                                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Control flow and capability calls                     | All 23 frozen event traces in `execution_predecessor_test.go`; exact capability calls through actual preparation, shell processes and controlled HTTP models in `playbook_predecessor_calls_test.go`.              |
| Whole-definition permissions                          | All 22 TS policy captures through actual native preparation in `playbook_authorization_test.go`.                                                                                                                   |
| Publication, parallel drain, timeout and cancellation | Existing runtime `execution_host_test.go`, canonical pump/replay tests and `playbook_publication_test.go`; abandon retains the original receipt.                                                                   |
| Storage-worker replacement                            | `playbook-execution-runtime.test.ts` kills the actual data worker, confirms a new writer PID, preserves saved records and the active guard, and appends once.                                                      |
| Model replacement and IDs                             | Actual Core loss during a prompt stream and between model rounds; selected-agent result repair; six distinct step/loop/helper tool identities with the same provider ID.                                           |
| Helper cleanup and resume                             | `playbook_helper_cleanup_test.go` preserves one append, JSON stdout, removed workspace, interrupted canonical completion, replay and final checkpoint deletion.                                                    |
| Typed values and paths                                | Native structured arguments preserve exact JSON types, current/sibling work-directory placeholders and literal environment placeholders.                                                                           |
| MCP compatibility                                     | Structured and JavaScript aliases, canonical permission denial, ambiguous/unknown names and builtin-only structured results.                                                                                       |
| Model-loop contracts                                  | Actual HTTP reasoning/context cases; discovery through malformed-argument repair; a three-megabyte durable result within its original budget; response limits, provider errors, repetition and held-tool ordering. |
| Public run isolation                                  | Native socket private-run checks plus retained route tests for foreign/shared/owned/initiated runs and the exact selected run ID.                                                                                  |
| JavaScript and media application paths                | M4.2 ports run the actual bundled identity/video pipelines and physical VM/process owner, including Core SIGKILL, output/checkpoint reuse and unchanged generation counts.                                         |

Focused ports pass, including 14 retained-route checks, full TS type checking and
the native socket visibility race check for the latest SSE correction. The final
combined candidate still needs all four complete review rounds and the normal
gate after qualified retirement integration and current-main reconciliation.

## Remaining milestone boundaries and release

- M4.2 owns JavaScript compatibility and final Node evaluator retirement.
- M4.3 owns bundled helper rewrites and coordinated preservation of customized
  deployed recipes, presets, adapters and helper settings.
- M4.4 owns full generation recipe/provider orchestration and retained-reference
  cleanup.
- M4.5 owns the final queue/supervisor transfer. This handoff does not launch a
  duplicate supervisor or claim those later milestones complete.

Repeat TS parity, isolation, holistic and simplification reviews until all four
are clear on the same integrated source. Any source/integration change invalidates
that clean round. Preserve concurrent main edits and consume only qualified
committed dependencies.

For release, push and build the exact committed revision. Recheck admissions and
live chat, inference, playbook, synchronization, media and audio work immediately
before cutover. Wait for useful work to settle, reconcile accepted outcomes, stop
the old owners and activate the new revision in the documented order. Do not
restart independent providers or replace user customizations as part of this slice.
Verify revision, health, affected native playbook behavior and served assets once,
then stop. Record release evidence and mark M4.1 complete only after successful
integration/deployment; clean up only task-owned worktrees, branches and stashes.
