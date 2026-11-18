# Automation and calendar runtime handoff

M5.1 is complete. Runtime release `06e73ee9` was built, activated and verified.
The pinned TypeScript predecessor is `73ba2c47`. Follow the [roadmap](go-migration-roadmap.md) and
[durability rule](../.cursor/rules/durability.mdc).

## Ownership

| Capability                                                     | Owner                                                      | Canonical state / continuation                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Rule validation, scheduling, evaluation, approvals and history | Existing `packages/automations`, composed by Core                    | Existing per-profile automation records and prepared frames                      |
| Runtime and user discovery                                     | Existing automation runtime with direct Core integrations            | Existing event outboxes, run snapshots and effects                               |
| Activity selection and persistence                             | Core internal activity subscriptions and native automation consumer  | Original publication identity and metadata; acknowledge after native publication |
| Notification action                                            | Existing native conversation notification owner                      | Canonical profile chat and original notification dedupe key                      |
| Todo action                                                    | Existing native agenda/todo owner                                    | Original `automationRunId` lookup and mutation context                           |
| Model action                                                   | Existing retained native execution provider                          | Original automation effect identity, result and physical receipt                 |
| Calendar synchronization                                       | Core service composed with existing calendar-sync owner and MCP pool | Existing sync links, conditional versions and pending intents                    |
| Automation and calendar sync HTTP                              | Core public authenticated routes                                     | Existing public projections, native mutation continuations and profile context   |

Each canonical profile automation directory uses the same native handle. Older
caller handles cannot open a second writer for that directory. Custom disposable
stores retain their explicit identities.

No canonical formats, additional queues, journals or execution authorities are
introduced. Shared filesystem operations remain with existing storage owners.
The old automation callback mailbox is removed.

## Lifetime and recovery

The Go application starts these services directly. Node startup/shutdown no
longer controls their lifetimes; the temporary Node lifecycle transport is removed.
Full releases use the private execution-host `quiesce-background` command to stop
automation admissions and drain accepted work, then stop calendar admissions and
drain accepted writes. `resume-background` resumes these two native owners if
cutover is abandoned. A legacy-host-only stop does not quiesce them.
Process-loss/drain qualification uses this production command in the controlled
test host; there is no test-only automation drain route.

Activity subscriptions start before other startup producers. A newly configured
profile gets its consumer before its first accepted private publication. Replay
retains the original publication identity and payload, even if stream metadata
changes. Unavailable storage retains activity for retry.

Model execution uses the existing retained provider and background connection,
with the predecessor's two-message untrusted-event prompt and no tools. Save the
original answer to its automation effect before acknowledging its physical
receipt. Owner replacement reobserves an existing identity; it does not submit a
replacement model request. Unknown outcomes retain the existing uncertainty
behavior. Confirmed failed receipts retire after the canonical failed run is
published. Provider reconciliation also covers completion removing effect rows
before a receipt acknowledgement reaches its owner.

Every native prepared mutation and its accepted result reach the existing
retained-write continuation before local publication. Cancellation uses that same
transaction boundary. Replacement restores the original envelopes before new
admissions; publication repair does not restage the mutation.

Full drain stops new evaluations and approvals, then waits for accepted native
runtime and foreground actions. Core-only replacement detaches local observers
with the existing detachment cause so accepted physical model work can survive.

Calendar passes coalesce. Observer disconnect does not cancel an accepted pass.
Shutdown prevents further writes and drains an accepted remote mutation through
its acknowledgement. Incomplete snapshots cannot authorize deletion. Canonical
pending intents and conditional versions reconcile a lost write receipt.

Positive automation/event/todo observations and calendar link guards/status use
the existing opaque application checkpoint. Missing known storage is unavailable,
not a new empty store. No remote call holds a store lock.

### First production cutover

The predecessor keeps calendar link guards in its TS process. Before retiring
that process, capture positive link-file/directory observations through the
existing native calendar-sync scan, without applying any item or calling a
remote provider. Retain the status and all guards with the release evidence.

For the first cutover, stop the predecessor Node host while its Go and execution
owners remain available: its existing shutdown drains the old automation and
calendar services. Refresh the local inventory against the captured guards before
stopping those native owners. Missing or replaced sources require repair before
cutover; they cannot establish a fresh baseline. Capture their final opaque
application observations. Stop the old native services, start
the replacement execution provider, and seed those same observations with the
calendar guard/status in the existing agenda checkpoint before starting Go Core.
Recheck directory identities and known files at that boundary. This is an
operator handoff through the existing observation API, not a new runtime store.

An existing remote-provider outage remains visible and retries normally after
the handoff. It does not authorize clearing links, pending writes or configuration.

## Qualification and release

1. The unchanged predecessor contract group passed 83 TypeScript tests before
   implementation. Its sources and hashes are retained separately.
2. Existing native predecessor fixtures retain 341 automation store cases,
   15 execution scenarios and ten calendar synchronization scenarios. These
   remain independent expectations, not replacement-generated snapshots.
3. Native public HTTP tests transfer CRUD, history, trusted approval/denial/
   cancellation actors, conflict statuses and profile isolation assertions.
4. Native activity tests cover original publication metadata, selective
   persistence, private visibility, first-profile publication and service restart.
5. Controlled model tests cover canonical notification dedupe, success and
   provider failure, returned-answer recovery and receipt retirement.
6. Calendar service tests cover native MCP export without echoes, status,
   configuration isolation, coalescing, cancellation, retained storage guards and
   draining an accepted remote write without repeating it.
7. `TestNativeAutomationsSurviveCoreProcessLossAndDrainWithoutNode` kills an
   actual Core process during a held model request while its native execution
   process survives. Its replacement continues a healthy todo source, saves the
   original answer, publishes it once and drains its receipt with one model
   request. Both children have no programs available on `PATH`.

8. `TestNativeCalendarReconcilesAcceptedWriteAfterCoreProcessLossWithoutNode`
   kills Core after a controlled provider accepts its write. Replacement
   reconciles the original pending identity without repeating the remote write.

The production TS calendar service is removed. Its 25 unchanged reconciliation
assertions remain in a test-only controlled-provider driver to the native owner.
Remaining event/todo TS callers carry data; native writes wake the runtime.

The TS automation runtime/data adapters, tool adapter, HTTP modules and unused
automation-application transport are removed. Their store/evaluator contracts are
covered by independent captured native traces and explicit native integration
assertions. Schema and actual tool/Core replacement assertions remain in
`automation-native.test.ts`.

All four reviews (predecessor, isolated, holistic and simplification) were clear
on final tree `a3c316fc9e95ac546564c7eb588b80f28252c1ed`. Normal hooks passed
Go race/vet, types, lint, documentation, build, 3,258 unit tests and 166 browser
tests. Two existing unit tests and one existing browser test remain skipped;
no skips or deadline increases were added for this migration.

The combined release preserves tokenizer/tool exposure, immutable recall versions
and Songya lookup fixes. Replacement helper readiness restores only its
predecessor's scoped drain; independent operator pauses and actual Core shutdown
stay closed. Native automation and calendar lifetimes remain independent of that
helper.

The handover preserved configuration, customized workflows, memory source records
and pending identities. Brief verification covered exact artifacts, health,
public admission, served assets, a controlled record-only automation observation,
calendar recovery state and retained recall. It made no notification, inference
or remote calendar mutation. Task cleanup is complete.

M5.2 and the other unfinished roadmap items remain open.
