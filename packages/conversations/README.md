# Conversations

Go Core embeds one serialized `Owner` for conversation storage and application
policy. HTTP handlers and remaining TypeScript callers use that same owner;
TypeScript calls enter through Core's private Unix socket. Raw file operations,
job transitions and background notification settlement share the native writer
lock. Filesystem operations use `packages/storage`.

Each conversation has one authoritative Markdown file containing its messages,
notes, read state, queue receipts, actions, saved results and recovery state.
Active, archived and worker locations retain their existing layout. The
profile-wide `.message-sequence` allocates numeric message IDs. Document revisions
and source fingerprints protect concurrent edits. Publication atomically replaces
the complete file and removes its temporary files afterward.

## Sessions, messages and privacy

The owner supplies session listing, creation, metadata, archive placement,
listening focus, message reads and mutations, reactions, lexical search and
public response projections. Listing supports limits, remaining-result headers
and filtering to enabled listening sessions. It isolates damaged conversations
and retains their last readable header facts without treating damaged history
as empty. File paging and literal searches retain their character offsets and
byte budgets. Search creates no persistent index or historical embeddings.

The same owner supplies exact-message and Markdown-file read/list/search tool
callbacks. Privacy checks, message selection and result projection share one
native request; remaining Node callers carry its directory, observations and
unlock grants as opaque data. Core renders editable argument diagnostics.

Conversation-note writes, Markdown-file edits and assistant-first `create_chat`
calls also use this owner. Native preparations and saved outcomes travel through
the execution host's existing retained-write receipt. Recovery preserves newer
notes and transcripts, and delayed work cannot recreate a deleted conversation.
File edits share the canonical writer's revision, cleanup and read-state policy;
creation shares its allocator, exclusive publication and stable invocation IDs.

`next_chat_message` also selects and pages original user messages in this owner.
Its privacy checks, source hashes and reader bookmark use the same serialized
request and canonical document. Accepted pages survive Core replacement without
moving a newer bookmark. Continuation-phrase classification is shared with chat
context; TypeScript no longer maintains its own reader or phrase policy.

Read acknowledgements are tied to the exact public reply version. A stale read
cannot acknowledge newer output. Read acknowledgements do not invalidate prepared
edits; changes to their source content still do. Privacy masking, parent-chain locking and
password verification use the existing metadata and scrypt parameters. Unlock
grants and pending grant slots live in the native owner, scoped to the execution
host's lifetime. Replacing Go preserves them; replacing the execution host clears
them. Explicit locks revoke immediately. Delayed or background recovery cannot
grant access over a newer lock or revoke a newer accepted unlock.

History edits capture their source fingerprint and queue boundary before
publication. They invalidate obsolete derived context and queued input while
retaining newer input, including equal timestamps, and accepted action outcomes.
Listening transfers disable the previous listener before enabling the next and
recover forward without restoring stale snapshots. Append receipts reconcile
lost replies, and manual names win over delayed generated titles.

Deletion reserves a conversation before the execution host cancels its accepted
work. New admissions stop while accepted outcomes and cancellation settle. The
owner then removes the complete Markdown file. Native in-memory observations
retain the deleted identity and compact send receipts so late callbacks cannot
recreate it. A new explicit notification can reopen its fixed system channel;
an older post retry cannot do so.

Public mutations retain their prepared request and saved result with the
surviving execution host. After Go replacement, the native owner resumes that
continuation. Retrying notifications or context invalidation cannot republish an
old transcript over a newer edit. Clear callbacks retain the original run and job
identities so delayed cancellation cannot stop work accepted after the clear.
A model completion that races that clear settles as cancelled without restoring
its removed reply.

## Jobs and execution

The package owns action encoding, call deduplication, dependency admission,
interrupted-job recovery decisions, queue ordering, ordinary-worker budgets,
coordinator exemptions, polling deadlines, resource reservation decisions,
cancellation classification and result normalization. Workflow parsing, typed
substitution, iteration admission/linkage, worker outcomes, aggregation and MAGI
calculations use the same canonical records.

Tool-result references, bounded retrieval, integrity checks, retention and paged
checkpoints use this owner. Checkpoints retain IDs and version observations;
full results stay in their conversation/action records. Missing accepted work
and damaged checkpoints defer recovery or cleanup rather than authorize another
action. Inventory discovery finishes before shared resources become available;
independent work can continue while an affected inventory awaits repair.

The Go `JobHost` owns live tool registrations, dispatch, waits, supervision,
host-wide resource leases, cancellation, shutdown and canonical result handoff.
Retained playbook/device hosts keep physical handles and raw outcomes; remaining
chat/background hosts supply model requests and recall. Go Core owns result and
attachment delivery, failure-continuation eligibility and delivery acknowledgements.
Go replacement detaches its observers and reattaches accepted actions without
releasing their leases or executing them again. Returned outcomes and accepted
deliveries remain retained until local publication is confirmed, including during
shutdown. Local acknowledgement failures do not repeat accepted external effects.
Raw callback dispatch returns canonical external acceptance; model-facing dispatch
waits for external completion. Both use the same admission, leases and waiters.

Tool permissions, contextual eligibility and catalog/exposure calculations reuse
native settings and privacy rules. The host retains schemas, connections and
run-local discovered/used names. Permissions are checked again before a callback
runs, including after asynchronous connection or skills loading.

## Background and private conversations

Autonomy schedules, due ordering, fairness, rest receipts, completion decisions,
session rotation and private Markdown topics use the native owner. Follow-up
validation, deadlines, claims and cancellation share canonical queue and action
state. Changed source turns invalidate their follow-ups. Topic edits retain their
fingerprints through retries; schedules retain cycle and invocation identities.

Private thoughts retain source validation, session creation, contribution
publication, technical pause/resume/termination and continuation bookkeeping.
Go Core supplies fingerprint-bound native streaming observations and executes
ordinary model/chat work. Its application timers reuse these policies directly;
interrupted creation, continuation or delivery keeps the original identity and
accepted results. The retained execution lifetime carries physical streams and
receipts across Core replacement. See the [runtime handoff](../../docs/go-thinking-runtime-handoff.md).

Notifications use the Notifications conversation and per-profile `push.json`.
Native code owns deduplication, registration/transfers, binding checks, ordered
delivery, retries, guarded acknowledgement, provider discovery, Google OAuth and
FCM sending. Go Core supplies the shared authentication owner and supervises delivery.
Its opaque conversation checkpoint retains pending outcomes and storage guards
with the surviving execution host across Go replacement. Confirmed provider results remain retained while
local settlement recovers. Go replacement must restore that state before sending.

Subconscious inspection projects private sessions, runs, actions, queues, saved
results, provenance, contributions and schedules. It validates ownership and
privacy without initializing stores, recovering runs, confirming publications,
acknowledging results or invoking models/tools. Go Core adds native activity and
live-run observations; the model host supplies transient request metadata.
Unavailable storage remains distinguishable from an
empty successful result.

SOUL reaction reviews select observations and acknowledge only the reviewed type,
content hash and timestamp. Changed reactions stay pending. Retried acknowledgements
confirm accepted writes without another revision. Review observations retain
native directory identities across asynchronous work and owner replacement.

## Build and verification

Build with `npm run core:build`. Run `npm run conversations:check` and
`npm run core:check` for native race tests and vet. Application and browser tests
exercise the same public APIs and execution callbacks used by Clara.

The `testdata/*predecessor.json` fixtures retain captured results and canonical
bytes for storage, search, mutations, jobs, workflows, queues, autonomy,
notifications, private thoughts, privacy, inspection and tool policy. Comparisons
keep the original fixtures and assert named durability corrections separately.
`application-predecessor.json` covers session/message projections and search.

Recovery tests exercise the actual Core owner and disposable execution hosts:
process loss around publication, retained public preparations and saved results,
partial replies, versioned acknowledgements, deletion, accepted outcomes, private
grants, unavailable storage and concurrent edits. Public recovery is tested without
reissuing the original HTTP mutation; a saved continuation must settle without
changing a newer canonical edit.
