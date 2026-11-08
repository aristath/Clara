# M3.8 coordinated chat cutover

The integrated implementation is undergoing final qualification. M3.8 remains
unfinished until the clean review round, normal gates, main integration and joint
M3.7/M3.8 production release are verified. No M3.8 production cutover is recorded here.

TS predecessor: `ffe7319c4b5a7b5353024839d3f18a2b5b7be36a`.
Qualified preparation `a9dc1b85` and M3.7 dependency
`6668c70d407e1deece09eb99e1d67e349d250c29` are integrated.

## Native ownership

Public `POST /api/chat`, native queue producers and retained TS launch callers
share `startPersistentChat`. Go owns request admission, foreground model handles,
context, tool dispatch, steering, cancellation and transcript/result publication.
The TS public POST route and its separate `executeChatRun` adapter are removed.
Retained M5 callers use the existing start/wait data interface.
Queue receipts, steering and voice submission await the existing retained live
observation asynchronously. A pending first observation remains an active
registration: a second public chat start returns busy, and native session reads
wait with their request context rather than treating the run as missing.

The implementation composes existing owners:

- `conversations.Owner`: canonical chats, jobs, queues, results and guards.
- `LiveRuns`: exact user/run state, cancellation, events and replay subscriptions.
- `JobHost`: dispatch, live coroutines, resource leases and settlement.
- The response package: foreground and isolated model HTTP exchanges.
- Existing invocation/publication receipts: started work and accepted raw outcomes.

Generic agents dispatch their canonical workflow child directly. Isolated
`spawn_agent` model exchanges execute in Go. Their existing receipt retains the
started exchange and raw returned completion before presentation. An interrupted
unfinished exchange remains unknown; it is never automatically repeated.
The opaque retainer preserves accepted raw replies over delayed registration frames.
No second scheduler, store, provider registry, lease manager or journal is added.

Physical Node replacement leaves foreground models with their original Go
lifetime. Isolated models retain their raw outcome before their job observer is
replaced. Actual Go process loss interrupts foreground inference while preserving
accepted text, tool results and attachments; isolated returned completions survive
through the retained receipt. Reconnect does not rerun accepted effects.

## Cancellation and deletion

Conversation facts and cancellation bind the existing Go lifetime. They do not
wait for physical-provider replacement to drain the model being cancelled.
Clear captures the original run/jobs, edits history once, and saves native abort
state and canonical cancellation intents before acknowledgement. Physical work
settles asynchronously with accepted outputs and resources preserved. Replaying
clear cannot select newer or foreign work.
Reading conversation facts binds the Go lifetime without constructing a job host
or starting scheduling. Explicit execution starts the shared supervisor; deletion
can bind an owner solely to settle its accepted jobs. Clear retains cancellation
intents while an execution owner is unavailable.

Deletion reserves canonical admission, stops accepted jobs and waits for every
native invocation's actual cleanup, including older terminal runs whose replay
has expired. It physically removes the conversation only after that cleanup.
A recoverable observation failure retains deletion for repair instead of claiming
success. Node conversation callbacks retain only data/subscription/voice work.
Deletion marks discarded history before aborting: the existing live owner drops
its unflushed batch, stops its flush timer and rejects late prose. It still waits
for the original invocation and preserves accepted job outcomes in their receipts.
HTTP replay, WebSocket subscriptions and private expiry retire native invocations
together with their replay. Successfully expired identities are retired even when
a later observation fails; unfinished cleanup remains awaited until it completes.

`CheckNewThought` supplies HTTP preparation and atomic canonical admission.
Unaccepted runs recheck their assistant anchor, privacy and normal/unarchived
metadata. Accepted replay keeps its original identity despite newer edits.

## Remaining boundaries and release

JavaScript playbooks, selected script agents and remaining device/media/service
capabilities retain their documented M4/M5 owners. Nested Go jobs → JavaScript
playbooks → Go children keep existing parent linkage, coordinator exemptions,
resource leases, cancellation and result receipts.

The old M3.6 shutdown rejects Node public requests and keeps callbacks reachable,
but also stops workers and aborts chat; it is not a root-only quiescence API.
A global job/run admission stop must not be used while useful work still needs
children. Refresh complete idle observations, quiesce notifications, refresh idle
again, then stop Node before Go and verify actual process exit. Keep the admission
race between the last observation and shutdown explicit when reconciling the
release boundary. Do not claim useful-work drain from service state alone.
See [operations](operations.md) for process ownership and restart semantics.

## Qualification evidence

The captured public-route predecessor fixture covers 21 admission/options cases.
Native checks cover atomic anchor/privacy admission, accepted registration replay,
original cancellation scope, unavailable observations and isolated-model receipts.
The assembled application test uses actual authentication and public POST/replay,
checks cross-profile rejection and ephemeral isolation, and executes a real native
`read_file` job through the shared supervisor with no legacy execution callback.
A held first-observation browser fixture verifies repeated queue acceptance,
queue/session reads, both steering forms and retry deduplication; another profile
continues reading independently. Voice submission retains its command while
awaiting the same asynchronous run read.

Actual Go process-loss caller tests retain foreground text, append-once file
writes, tool results and image attachments through unavailable storage and repair;
they reject late callbacks and compare reconnect replay. Isolated model tests
exercise loss before dispatch, during HTTP and after a raw reply, including a late
registration frame. Native replacement checks cover cancelled/superseded observers,
publication repair and cancellation of an active model after Node replacement.

Existing assembled tests exercise nested JavaScript/Go children, cancellation,
resource retention and coordinator slots. Required full gates and all four review
perspectives must still pass on the same unchanged integrated candidate.
