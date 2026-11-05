# Conversations

Go implementation of Clara's existing Markdown conversation storage and lexical
search. The format, numeric message IDs, revisions, search ranking and limits,
and synchronous application interfaces are retained from the TypeScript engine.

Each conversation still has one authoritative Markdown file. Notes, queue
receipts, reading state, compacted views, action records and recovery information
remain inside it. Active, archived and worker locations are unchanged. The
existing profile-wide `.message-sequence` remains the message ID allocator.
The package adds no persistent indexes, companion files, databases or migration
format. Atomic publication uses temporary files that are removed after writing.

The package owns the Markdown codec, action encoding, document access and
publication, archive placement, revisions, message ID allocation and lexical search. It also owns the tool-job ledger, call deduplication, dependency admission,
interrupted-job recovery decisions, workflow coordination and failure/resume acknowledgements.
It also owns queue selection, ordinary-worker budgets and coordinator exemptions,
pending polling deadlines, resource reservation decisions, cancellation/shutdown
classification, result normalization and external-job handle extraction. Core
retains callbacks, promises, timers, abort controllers, execution registrations
and host-wide resource leases. A replacement calculation worker cannot forget a
live action or release its resources.
Workflow parsing, typed substitution, iteration admission/linkage, worker outcomes,
stopping, cancellation, aggregation and MAGI decisions use the same job/queue
owner and canonical conversation files. Core retains execution and live signals;
no additional service or durable format is introduced.
Tool-result references, bounded retrieval, saved-output integrity and retention,
checkpoint creation/recovery/paging, observed-version acknowledgement, and accepted
job reuse also use this owner. Checkpoints contain IDs and version observations;
full results stay in their existing conversation/action records. Core supplies
authenticated context and live observations and retains execution and notifications.
Lost replies reconcile existing publications; unavailable accepted jobs and damaged
records defer recovery or cleanup without resubmitting actions.
The same owner implements autonomy schedule transitions, due ordering and fairness,
rest deduplication, completion decisions, session selection/rotation, and private
Markdown topic operations. Foreground follow-up validation, deduplication,
completion/deadline decisions, claims and cancellation use this same worker.
The durable chat queue uses this owner for receipt lookup/normalization, acceptance,
FIFO admission, transcript linkage, claims, retries and guarded completion.
Every canonical write applies history cutoffs and protects discarded/completed send
receipts from stale restoration. Deleting a chat removes its queue receipts with the Markdown file. No separate
receipt ledger or persisted deletion format is introduced.

Durable foreground conversation edits use this owner as well: session creation,
metadata and listening focus, message append/replacement/clear, reactions, deletion,
and automatic titles. Canonical cleanup removes obsolete derived context and keeps
accepted action records and outcomes when their messages disappear. History edits
invalidate queued input in the same publication. Deletion physically removes the Markdown file after Core settles active actions.
The existing in-memory worker guard retains removed identities and compact send
receipts, preventing late callbacks from recreating chats without persisting a tombstone.
Core retains authenticated context, process-local unlock grants, live aborts and job cancellation, model
requests, subscriptions, and in-memory caches. Those effects follow publication.
Listening transfers disable other listeners before selecting the target and recover
forward after failure; they never roll stale snapshots over concurrent edits.
Append receipts and retained observations reconcile lost replies through the existing
worker transport. Automatic naming shares the append/history publication where useful;
manual names always win over delayed model output.
History edits retain the native source fingerprint and queue boundary before publication,
so recovery leaves newer accepted input runnable even when timestamps are equal.
The Notifications owner can explicitly reopen its fixed system channel after deletion;
its retained source fingerprint prevents an older post retry from doing so.

Every canonical write invalidates a follow-up whose source changed. Completion
checks share the existing action ledger and include retired receipts when their
timestamps anchor a follow-up's pause. It uses storage's durable regular-file operations and
the existing conversation writer; there is no separate autonomy executable,
execution ledger, database or persisted format. Core supplies live run/job facts
and retains timers, model execution, API/tool wiring and subscriptions.

The same owner handles source-bound private thoughts: session creation, source
validation, contribution delivery, technical pause/resume/termination, and
continuation bookkeeping. Core supplies fingerprint-bound live content for
streaming source messages and presents selected contributions as runtime
observations. Interrupted creation and delivery reuse the existing conversation
records, with no companion transcript or delivery ledger.

Notifications share this owner: message publication/deduplication/recent selection,
subscription registration and profile transfers, binding checks, ordered delivery
selection, retry decisions and guarded acknowledgement. The existing Notifications
Markdown chat and per-profile `push.json` remain authoritative. Core supplies
authenticated registration facts and public reply tokens. The Go worker owns
profile discovery, live device checks through the authentication package, polling,
FCM sending with Google OAuth, and shutdown. Core supervises its opaque pending
results across native worker replacement; provider results remain retained through
local publication recovery. No new executable,
message history or delivery ledger is introduced.

Core retains native directory observations through worker replacement. Topic
mutations retain a native fingerprint until publication is acknowledged, so a
lost reply can be reconciled without overwriting a concurrent edit. Schedule
transitions reuse cycle and invocation identities. Damaged records stay intact
and failing scopes are deferred while healthy scopes continue.

Raw-file paging and literal archive searches also use the package, with their
existing character offsets and byte budgets.

Existing TypeScript callers retain their runtime
caches, API record projection, streaming state and application lifecycle hooks: tool/provider calls, abort controllers, live resource leases,
compaction inference, memory recall, access checks and UI delivery.

Build with `npm run conversations:build`; check with
`npm run conversations:check`. The `.bin/conversations` executable accepts
newline-delimited JSON requests on stdin and returns one JSON reply per line.
The TypeScript bridge keeps one Go child alive. A supervised I/O worker preserves
the existing synchronous mutation ordering and reports worker failures to blocked
callers. Small document edits cross the pipe as changes against the observed
snapshot; the Go writer still checks revisions and publishes the complete file.
Canonical parser changes are reflected in the existing in-memory caches. Transport uses pipes
and memory; it does not create transport files or a network service.

The JS host retains Go-authored identity guards for accepted unfinished jobs in
memory. A restarted worker restores those guards before admission, so missing
records remain recoverable and cannot authorize duplicate actions. Checkpoint
damage is reported as retryable storage state; readable work remains usable.
Job writes retain the source fingerprint and retry conflicts through the existing
job recovery path, preserving concurrent chat edits and already-produced outcomes.
Inventory discovery completes before indexing. Storage identifies its own
temporary publication artifacts; the action loader ignores those artifacts in
favor of the canonical Markdown records. A worker interrupted before publication
therefore leaves accepted actions recoverable and resource admission available.

Runtime planning reads metadata and prepares admissions in one request. Core
registers each claim before publication, then retains its exact queued-to-running
transition until acknowledgement. The existing running row is its receipt;
reconciliation preserves newer cancellations and concurrent edits. No claim file,
reservation store or additional recovery journal is introduced. Returned outcomes
and accepted deliveries stay in Core until their publication/acknowledgement is
confirmed, including during shutdown. Pure outcome normalization and external
tracking share one request, outside the executable callback.
Completion reads cancellation state, classifies the result and publishes it in
one ledger request, replacing the former three separate bridge calls.

`testdata/job-policy-predecessor.json` captures 408 actual TypeScript policy
observations, and `testdata/job-runtime-predecessor.json` captures six actual public
runtime traces. Replay covers queue/concurrency/resource order, cross-profile
leases, poll timing, recovery, cancellation and delivery. Runtime traces exercise
the corresponding real native tool classifications instead of test-only policy
callbacks. Integration faults kill the actual conversations worker around planning,
admission, outcome classification, release and delivery acknowledgement.

Explicit recovery corrections accompany this migration: a lost admission reply
previously left an unexecuted action classified as an unknown interrupted effect;
Core now retains the pre-effect registration and reconciles the existing row.
`testdata/job-profile-predecessor.json` records the old selector missing current
chat/action stores because it required a retired `tool-jobs` directory. Discovery
now enumerates real profile directories through storage and keeps resource
admission closed until their inventories recover; resource-free work continues.
Completed outcomes survive transient publication/release failures during shutdown,
accepted delivery callbacks are not repeated merely to repair local acknowledgement,
and runtime shutdown does not set a user-cancellation flag on Songya writes.

`testdata/predecessor.json` contains synthetic examples captured from the original
TypeScript implementation before replacement. Tests compare serialized Markdown,
decoded values, validation errors, selected-message recovery, action summaries,
Unicode behavior and lexical search. The original application integration tests
exercise streaming, edits, archive/restore, privacy, queued input, accepted work,
action outcomes, compaction and recovery through the Go implementation.

`testdata/autonomy-predecessor.json` captures TypeScript autonomy behavior before
replacement: normalization, schedule bytes and deadlines, topic hashes/order,
conversation metadata and archival boundaries, and scheduler traces. Native
race tests and application recovery tests additionally cover stale observations,
concurrent rest requests, unavailable state, and real native-process exits before
and after publication.

`testdata/follow-up-predecessor.json` captures actual TypeScript follow-up
decisions, execution requests, errors and canonical bytes before replacement.
The captured completion case exposes a predecessor defect: retired delivered jobs
disappeared from the completion timestamp calculation. The native regression
keeps the original fixture and proves the pause starts after that work finishes.
Recovery tests kill the actual worker around choice publication and claims, then
verify stable identities and no repeated dispatch after run registration.
Queued input now cancels a choice in the same canonical write. The predecessor
used two writes and could report a saved reply as rejected when cancellation
failed. Its captured queue case retains the original bytes; comparison explicitly
accounts for the single removed revision increment and checks everything else.
The source turn's own running input receipt is distinguished from a later reply,
so choosing a pause during that turn does not cancel the choice itself.

`testdata/queue-predecessor.json` captures twelve actual TypeScript scenarios before
replacement, including decisions, errors, requests, IDs and canonical bytes/modes.
The differential test accounts explicitly for each removed publication revision;
all other captured values and bytes must remain identical. Real-process tests kill
the worker before/after acceptance, claim, retry and both run-registration writes.
The original TS source also reproduces cleared/deleted sends being recreated after
a lost acknowledgement; native regressions retain compact receipts to prevent it.

`testdata/workflow-predecessor.json` captures twenty actual TypeScript workflow
scenarios at `429f9d5c`, before replacement, including direct children, worker
conversations, queue/run linkage, and canonical bytes/modes. The boundary fixture
`workflow-values-predecessor.json` was captured from the same original sources.
The original captures remain unchanged. Regressions intentionally correct late
polling admitting children after completion, missing run/checkpoint outcomes
becoming successful results, and lost admission replies failing to activate the
saved worker. Missing state defers recovery instead of repeating accepted work.

`testdata/notifications-predecessor.json` covers notification results, canonical
Markdown/registry bytes, registration renewal/transfer, retry timing and Firebase
payloads. Application recovery checks interrupt the actual worker around publication,
registration, unsubscribe and settlement, and repair unavailable acknowledgement
storage without repeating provider sends.

`testdata/mutation-predecessor.json` preserves 41 scenarios captured from the actual
TypeScript implementation at `8b159c58a4432a61e0ae99917406e4e20c275628` before
replacement. Its original normalized capture digest is
`40fdc0d56fa172d93511356511166ebf3f61d798f15c56e5b14afaae4d2228f3`.
The differential comparison checks original values, errors, canonical bytes/modes,
notifications and application effects. Named exceptions assert combined publication
counts, new append identities, retained terminal outcomes, compact deletion receipts,
and the captured listening rollback defect. Original fixture bytes are not rewritten
to match new behavior. Native tests fail the listening target publication after the
other listener is disabled and verify forward recovery. Transport tests kill the real
Go process after each mutation publication but before Core receives its reply, then
check saved bytes and returned identities. Clear/delete integration tests finish live
runs without broadcasting discarded text or restoring removed history.

## SOUL reaction reviews

The same conversation owner counts pending reactions without building context,
and checks the 100-reaction threshold while selecting up to 200 observations in
one request. Ordering, numeric-ID context windows, archived/worker chats and
profile boundaries retain their existing semantics. Core sends the original
public rows to models and retains sparse native observations separately.

Acknowledgement groups work by conversation. Only the reviewed type, content hash
and reaction timestamp can be consumed. Each logical acknowledgement uses the
canonical writer and its existing revision behavior. Changed reactions remain
pending; duplicate acknowledgements and lost replies confirm accepted writes
without rewriting them. A cheap admission check reuses the conversation owner's retained directory
identities for active, archived and worker locations, so a later review cannot
mistake missing or replaced storage for an empty archive. Each review retains that native snapshot across worker replacement. Damaged conversations stay intact; healthy work continues,
and incomplete discovery cannot become an authoritative below-threshold result.

Core uses the existing worker asynchronously, retaining timers and LLM/MAGI work.
`scripts/soul-reactions.mjs` remains a thin count/list/mark adapter. Its 27-step
TypeScript predecessor fixture checks exact CLI results and canonical bytes;
recovery tests cover stale observations, partial acknowledgement, real worker
loss, owning-process restart and concurrent synchronous/asynchronous replies.

## Subconscious inspection

The conversation owner selects read-only private session summaries and detail
views, including stored runs, actions, queues, saved results, source provenance,
returned contributions and topic-specific autonomy schedules. It reuses native
session classification, canonical readers and action ownership checks. Inconsistent
action/result ownership is reported without exposing another session's records.

Core supplies trusted process-local unlock grants and retains browser authorization,
live status/activity enrichment and transient exact-request snapshots. The native
admission query for context inspection returns no transcript. Stored views use one
native request and reuse reads within that request; there is no inspection cache
or additional storage. Global action validation retains existing warning behavior.

Queries never initialize or repair stores, recover runs, confirm publications,
acknowledge results, write files, or invoke inference/tools. Existing native guards
retain directory identity and schedule availability through worker replacement;
unavailable storage cannot become an empty successful listing. Schedule observations
remain unconfirmed so the regular schedule owner can still perform its durability work.

`testdata/inspector-predecessor.json` captures 76 actual TypeScript reads from
`005302c295d66763c7e77b23dc6bcb6747c18163`, with 29 deduplicated canonical fixture
states. Adapter comparisons include complete results/errors, live context and
phase observations, exact payloads and unchanged canonical bytes. Fault tests
kill the actual Go worker before/after a reply and the owning Node process, then
verify read-only continuation. Native race tests cover shared readers and guards.

## Conversation privacy

The same native owner implements password-verifier creation/verification, privacy
metadata changes, masked names and parent-chain locking. Inspector and foreground
checks share the worker ownership, cycle and missing-parent rules. Public summaries
retain their direct-session privacy semantics. Existing scrypt parameters and the
stored salt string interpretation are unchanged; existing passwords need no reset.

Core retains only process-local grant slots. Native worker replacement preserves
unlocks; a full Core restart clears them. Explicit locks revoke immediately, even
when damaged storage prevents the timestamp update. Other grants follow successful
publication before subscribers are notified. Background recovery never grants
access and cannot revoke a newer accepted unlock.

Native preparation fixes the exact verifier, timestamp and source observation.
The existing mutation writer publishes it, and the existing Core recovery loop
reconciles the same plan after interruption without repeating a logical update or
replacing a newer edit. No grant file, privacy journal or additional service exists.
`testdata/privacy-predecessor.json` captures 108 real TypeScript operations at
`d63e74cf`; native replay compares results, grant effects, exact Markdown and modes.
The captured failed-write unlock defect remains recorded in that oracle; replay
explicitly requires the corrected result of no new access grant. Header-only
foreground fallback and strict inspector reads retain their separate behavior.

## Tool policy

The existing calculation bridge owns server-side tool permissions and exposure.
It reuses native settings normalization and the conversation privacy traversal for
advanced-tool inheritance, including ownership, private-parent locks and cycles.
One calculation caches its rows, then discards them; live changes are read again
on the next request. The existing 32-row advanced-preference limit is preserved.

Native operations select names from compact catalog metadata; schemas never cross
the calculation bridge. They project the permitted catalog, discovery responses, visible
schemas, and retained tool families. Core keeps schemas, effect callbacks, connections,
cancellation, and run-local discovered/used names. Pure calculations can reconnect
and repeat after a lost reply without repeating a tool or resetting those names.
There is no new worker, service, persistent grant, catalog store, or configuration.

`testdata/tool-policy.json` captures 477 actual TypeScript policy results; the
exposure fixture fingerprints 142 public observations from the predecessor at
`ca27a10c`. Filter fixtures retain ordered tool names; the exposure observations
check the complete schema objects retained in Core. Only
the nondeterministic MCP attempt timestamp is normalized. Separately captured
predecessor defects are explicitly corrected to meet live authorization: revoked
builtin schemas are withdrawn, and an MCP reconnect cannot execute a tool revoked
while the connection was pending. Missing private-session metadata also cannot
expose parent-private controls; the original missing-row captures remain in the
fixture and the native comparison asserts the required recovery correction.

Contextual rest and follow-up eligibility reuse their native metadata predicates
in the same calculation. Core no longer reads the conversation or makes extra
bridge calls to decide whether to advertise those tools. A readable header can
keep unrelated tools usable when message history is damaged; the captured
predecessor failed the whole fresh catalog. Follow-up execution still validates
its full canonical history and preserves the damaged record on failure.
