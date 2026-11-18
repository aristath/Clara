# Native SOUL review runtime

M5.3 is complete. Runtime `8e82db7cd31e1b606a39aa3b94273eaf93f222b3`
was pushed, built and verified on `clara.local` on 2026-11-11. The TS behavior
reference is `3ff984642f5da18bbf4b357e779c2c486419722d`. Integration includes
the context-authority release `c1d7c826`. [The roadmap](go-migration-roadmap.md#m5--move-the-remaining-services-and-device-integrations)
tracks remaining milestones.

## Owners and callers

- [SOUL runtime](../packages/core/domains/soul_runtime.go): one daily scheduler,
  profile discovery, operator admission, cancellation, activity and lifecycle.
- [Pipeline](../packages/core/domains/soul_pipeline.go): prompt rendering,
  summarization/judgment, native MAGI workflows, draft iteration, publication and ACK.
- [Conversations](../packages/conversations/README.md): reaction thresholds,
  selection/context, original observations, guarded acknowledgement and recovery.
- [Identity](../packages/identity/README.md): voice projection, complete proposal
  validation, expected-version publication, canonical receipts and read-back.
- [Existing execution host](../packages/core/domains/execution_provider.go):
  physical model lifetimes and opaque continuations. Plain SOUL steps reuse the
  existing loop-protected completion transport. MAGI uses ordinary retained native
  workflow invocations and independent reviewers; there is no second job host.
- [Native CLI](../packages/core/cmd/soul/main.go): update/count/list/mark and
  inspection over the running owner's private Unix socket. It cannot open an
  offline store or start another scheduler. Commands and cautions are in
  [identity](identity.md#daily-reaction-driven-update).

The TS update/proposal/reaction coordinators, Node maintenance scripts and unused
programmatic workflow/MAGI wrappers are removed. Existing interactive tools retain
their native proposal and execution owners. Prompt files and canonical identity,
conversation, configuration and Songya formats are unchanged.

## Scheduling and recovery

The predecessor defines a daily 03:00 process-local trigger and explicit-false
disablement. It contains no SOUL maintenance window or idle gate. The migration
preserves that policy; it does not recreate the retired memory scheduler. DST
resolution preserves the first repeated hour and advances a missing hour through
the gap, as local JavaScript Date operations do. Restart rearms a future trigger
unless a batch was already admitted. Manual operations retain explicit-trigger
semantics even when scheduled reviews are disabled.

Idle deadlines remain volatile. Only admitted batches and undelivered results
appear in retained operation observations. Terminal receipts drop prompts,
settings and identity copies after their effects settle.

Each batch snapshots deduplicated login profiles. A damaged profile retains its
own work while healthy profiles continue. Per-profile admission prevents two
reviews from consuming the same cohort concurrently. Publication remains in the
single identity-owner queue, including edits of the main profile's shared private
voice. A concurrent edit produces `identity-changed` without acknowledging reactions.

Before an effect, the pipeline retains its exact request in the existing execution
host. Returned model/MAGI outcomes remain there until the terminal result is saved.
Prepared identity revisions retain the existing directory observation and receipt;
recovery confirms an accepted write rather than treating it as another edit.
Terminal review decisions retain their original reaction cohort before ACK.
Infrastructure repair cannot resubmit accepted inference, append duplicate identity
revisions or consume newer reactions. Read-back mismatch preserves the newer
identity and leaves reactions pending.

The model review has a one-hour deadline. Accepted local publication/acknowledgement
continues to settle through timeout or observer loss. Explicit cancellation addresses
the original invocation; it cannot cancel another queued review. Core replacement
detaches observers, while full quiescence stops admission and drains accepted work.
Positive directory/security observations restore before new mutations.

No new journal, data conversion, store, configuration selector or execution
authority is introduced. All Clara filesystem mechanics use shared storage.

## Verification and release

Current controlled-provider checks cover terminal results, complete front/private
definitions, malformed and rejected drafts, prompt substitution, DST/restart,
disabled scheduling versus manual operations, profile damage, unavailable roots,
concurrent identity/reaction changes, cancellation and overlapping admission.
Lost checkpoints before/after publication and after reaction ACK preserve the
original results and revision count. Native CLI checks cover owner-only transport,
large UTF-8 input and uncertain outcomes without offline fallback.

The assembled process-loss check kills actual Go Core during an accepted summary,
with Node and all other programs absent from PATH. Replacement completes the
original review and ACK with exactly two model requests and no identity rewrite.
All checks use disposable workstation data and controlled providers; none use live
inference or production qualification workloads.

The workstation gate passed native race/vet checks and 2,829 application tests.
The browser suite passed 165 checks; its one recovery failure exposed an idle
scheduler receipt, which was removed. That affected browser check then passed
with the rebuilt production Core. The native SOUL group, Node-unavailable
process-loss check, background-lifetime checks and final DST cases also passed
after their affected corrections. No test assertions were weakened.

All four reviews were clear on unchanged integrated tree `c7e33f50`.
Normal commit hooks passed formatting, lint, documentation, types and production
build. Integrated SOUL race checks passed; the 63 affected context checks passed
across scoped runs. Reflection assertions now follow the context owner's explicit
template-slot contract while checking source binding, uniqueness and conversation
isolation. Explicit small-budget eviction coverage remains intact.

The production revision was built and activated after accepted work settled.
The handoff preserved original authentication, filesystem and calendar guards,
terminal outcomes and existing configuration.

One brief verification passed loaded Core/execution artifact hashes, service
health, ordinary HTTP 400 chat validation through open admission, running native
SOUL inspection with a future local trigger and no retained review, and served
asset hashes. It triggered no SOUL rewrite, MAGI run, inference or reaction ACK.
Runtime probing stopped after success.

Remaining TS services and M5.4 onward stay outside this release.
