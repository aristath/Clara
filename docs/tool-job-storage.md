# File-backed pending tool jobs

This is an operator reference for persistence and recovery.
Clara observes and controls jobs through [the job tools](tool-jobs.md); routine
tool use does not require editing these files.

Core owns `users/<user-id>/tool-jobs/` beneath the normal Clara data root.
This includes generic jobs and their failure/resume delivery events, workflow
iteration checkpoints, and comic-strip checkpoints. Playbook execution, its
work queue, and unrelated phone/automation data keep their existing owners.

## Layout and ownership

- `items/<first-two-ID-characters>/<job-id>/meta.json`: scheduling, ownership,
  call identity, insertion order, dependency/resource keys, external handles,
  timestamps, cancellation/delivery state, compact context previews, and the
  optional failure/resume event with its original ID and retry/claim state.
- `args.json` and `result.json` in that directory: complete arguments and result,
  separate from scheduling metadata.
- `call-results.json`: completed child outcomes needed only by this unfinished parent.
- `comic.json`: the job's complete comic checkpoint, when applicable.
- `iterations/<number>/meta.json` and `result.json`: iteration state and a bounded
  preview, separately from its complete result.
- `operation.json`: a complete, short-lived redo record for a job mutation,
  including its next metadata and every changed payload.
- `state.json`: allocation high-water marks and migration receipt. Gaps are valid;
  event IDs and insertion order are never reused.
- `initialized`: successful initialization or completed migration.
- `staging/`: unpublished admission directories. A new job enters `items/` only
  after its full admission intent is durable. Unpublished crash leftovers cannot
  execute and are retained for inspection.

JSON records have redundant current `.bak` copies. They are not historical
snapshots. New directories are private (`0700`) and files are private (`0600`).
Symlinks and non-regular record files are rejected. Do not edit live records or
run another Core/manual writer against the same data root.

All stores for a root share one synchronous writer in the Core process, including
during development module reloads. The metadata index is rebuilt from files at
startup. Status, session, call identity, event, and undelivered indexes are
in-memory projections, not another authoritative catalog. Supervisor polling
reads active metadata rather than completed history or large payloads.

`job:...`, `loop:...`, and `checkpoint:...` handles address pending work only.
Results handed off to a caller use its normal conversation-owned result cache.
Recovery manifests lose completed IDs rather than retaining result receipts.

## Completion and retirement

After result handoff, all terminal job records are removed, including success,
failure, cancellation and unknown outcomes. Removal atomically moves the directory
to `retiring/` and clears all in-memory indexes; startup finishes interrupted
directory deletion. No archive, tombstone or completed-job receipt is kept.
Existing delivered terminal records are pruned on recovery and supervision.

Before retirement, waiting callers receive the typed outcome, dependencies settle,
and an unfinished parent stores any required child outcome in its own progress.
If Clara still needs to respond, a new minimal pending continuation stores routing
and a bounded outcome hint without the original arguments or result payload. It
is removed once acknowledged. Generated media retains the generation details;
ordinary conversation results stay in their existing transcript owner.

## Recovery and execution

A mutation saves its full redo record before materializing payloads and metadata.
The redo record remains authoritative until both copies of every affected record
are published. A terminal state and its required failure event commit together
in job metadata. Reads can use the committed operation while repair is pending;
a subsequent mutation first finishes the preceding operation.

Recovery retries every three seconds. Damaged bytes are retained in `.damaged`
files before repair. A readable current replica repairs its peer; conflicting
copies at the same revision are treated as ambiguous. Missing or unreadable
existing storage is not an empty new installation.

Unreadable jobs are excluded from dispatch while unrelated resource-free jobs
can continue. Resource-consuming admission waits while an unreadable ledger
could conceal a reservation. Once the record becomes readable, automatic recovery
restores its index and normal scheduling. An unreadable dependency never becomes
a successful prerequisite.

A result-save failure retries persistence with the returned result held in the
active execution; it does not call the tool again. Chat projection and failure
continuations have separate retry/acknowledgment state. A transcript delivery
failure does not repeat a completed action or regenerate media.

Startup preserves the established recovery policy: resumable coordinators resume;
started actions with unprovable external outcomes become `unknown`. Existing
external handles remain the authority for polling and cancellation. A filesystem
migration cannot provide exactly-once external execution across all crashes.
