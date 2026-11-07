# Saved tool results, checkpoints and recovery

The actual TS predecessor is `d81f4ea985580f22b1db25b169089b6873bca30f`.
Qualified M3.5 dependency: `c97c0e24e56e623e9a43bafecd12fc6bef51b47e`.
M3.6 remains in progress until its final reviews, integration and release pass.

## Ownership

| Capability                                                                   | Authoritative implementation                                                 | Remaining TS role                                              |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Saved results, references, integrity, paging, budgets and retention          | Existing conversation owner; `tool_results.go` and result store/readers      | Materialization inputs and caller-owned output bytes           |
| Checkpoint creation, collapse, retrieval, reuse, acknowledgement and pruning | Conversation owner; `tool_checkpoints.go`                                    | Apply returned message positions and pass acknowledgement data |
| Failure claims, observations, eligibility and grouping                       | Conversation/job owner; `tool_failure_context.go`, `tool_failure_plan.go`    | Pass native observations into the chat loop                    |
| Deferred delivery and canonical delivery acknowledgement                     | Core `tool_delivery.go`; existing execution host and retained write receipts | Existing listener retains opaque recovery frames               |
| Attachment visibility and projection                                         | Core `tool_delivery_parts.go`; existing media owner                          | Append returned parts and unavailable-attachment notices       |
| Continuation admission                                                       | M3.5 native run owner and canonical admission guard                          | Existing dispatcher launches native plans until M3.7           |

All canonical result, checkpoint, job and conversation writes use the existing
serialized conversation owner. File access uses `packages/storage`; media uses
Core's existing media catalogue. There is no new result store, journal,
acknowledgement registry or scheduler.

The Node provider delivery operation and its native polling/acknowledgement
branches are removed. `tool-job-delivery.ts` and its direct mock-based tests are
retired. Native predecessor comparisons and assembled application tests cover
those behaviors. Unused production reference/read/page/retention and low-level
checkpoint wrappers are removed; predecessor fixture utilities live in
`tool-result-test-support.ts`.

## Result and checkpoint behavior

Canonical job outputs remain in their existing records. Materialization returns
references and bounded presentation metadata; the TS caller already holds the
original body and does not receive another copy through IPC. Existing result
IDs, versions, hashes, formats and Unicode paging remain unchanged.

Checkpoint collapse parses observations, combines accepted manifests and
regenerates the bounded message in one native operation. TS applies the returned
positions to its existing message objects. Existing claim, acknowledgement,
reconstruction and retention rules remain authoritative.

Job retirement preserves canonical `iterations/` metadata and results, alongside
arguments and the aggregate result. These are retrieval targets for
`loop_results` and `read_tool_result`, not temporary execution receipts. Native
publication exposed an earlier race in which retirement deleted them before a
consumer paged the accepted loop output.

Unbound jobs stay available until a terminal result reaches its caller. The
existing execution driver's delivery retry map records that handoff and waits
for execution and all current observers to release the result before retirement.
A returned external handle is not terminal delivery. Pre-dispatch cancellation
therefore survives Core replacement without admitting the action again.

Foreground and deferred attachments share native visibility and media metadata
projection. Foreground keeps accepted text, healthy attachments and embedded
speech recipes when another attachment is unavailable. Speech-only projection
does not require file storage. Deferred delivery waits for missing owned assets
rather than acknowledging an incomplete publication.

## Delivery and recovery

The existing retained write receipt advances through prepared, saved, activity
envelope and completed phases. It survives replaceable Core loss through the
existing execution listener and remains until canonical delivery acknowledgement.

A prepared receipt resolves owned assets again and merges into the latest
message. A saved receipt repairs notification and continuation without replacing
the transcript. Removed messages or observed calls are not restored; newer edits
and existing result/attachment parts are preserved. Stable activity publication
IDs prevent repeated automation triggers across Core epochs.

Failure recovery reads exact native live state and global run history, including
archived chats, worker origins and compact ephemeral cancellation records.
Unavailable history is an error; verified absence is explicit null. Intentional
cancellation prevents continuation without discarding accepted output.

Eligibility and grouping remain native. The existing dispatcher receives plans;
M3.5's atomic admission guard rechecks queued event IDs, deliberate cancellation,
archive/privacy state and newer input before allocating a run. Cancellation or
acknowledgement between planning and admission cannot launch empty model work.
No second queue is introduced. M3.7 owns the remaining general dispatcher and
background scheduling handoff.

Assistant-message splitting reuses the canonical row's creation timestamp.
Replaying a committed split or crossing a clock-second boundary cannot replace
that identity and prevent the recovered run from publishing its next result.

Missing or unreadable sources preserve pending work. Repairing local publication
must not rerun an accepted action or generate another asset. Source directory
identities and original user/session/run/message ownership remain attached to
recovery. Damaged checkpoint cleanup does not block healthy failure delivery.

## Qualification

- Eight actual TS deferred-delivery captures and ten foreground-attachment
  captures pass against native execution, including shared-media visibility,
  display overrides, embedded speech and unavailable sources.
- Native receipt tests pass for lost publication observations, fresh-owner replay,
  exact notification scope, deduplication and canonical acknowledgement.
- Actual Core-loss tests pass in prepared and saved phases. A real image becomes
  unavailable after preparation, remains pending without bootstrap or early ACK,
  then publishes once after the same directory is restored. Newer edits survive.
- Native admission integration covers cancellation and event acknowledgement
  after planning, eligible sibling events and ephemeral cancellation after replay
  expiry and real Core replacement.
- Result-reader comparisons prove exact loop output and paging after delivery
  acknowledgement and real Core replacement. The existing checkpoint process-loss
  fixture also interrupts native collapse after canonical publication.
- Actual Core loss after a failure claim retains the same selected events and
  context for their original consumer. Another consumer cannot claim them, and
  acknowledgement prevents replay. Independent continuation plans still launch
  when another plan's dispatcher fails.
- Full current conversations and Core race suites pass. The integrated Node24
  suite passes 3,748 tests with three existing skips. Final normal hooks and
  release verification remain required before recording completion.

The milestone is not complete until normal hooks, current-main integration,
push, exact production build, coordinated idle cutover and the brief running
revision/health/affected-capability/served-asset verification pass. Preserve other
sessions' edits and clean up only task-owned worktrees and artifacts.
