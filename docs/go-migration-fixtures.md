# Go migration behavior baseline

This completes M0.4 in the [roadmap](go-migration-roadmap.md). It identifies
reusable behavior checks for the application rewrite; it does not implement the
[first Go host](go-host-handoff.md) or change application behavior.

Source baseline: **`467a7e28203200377cee11c2ef697d4f59fd0343`**. Reconcile changed callers and
contracts before each later handoff. The [inventory](go-migration-inventory.md) identifies their native owners.

## Coverage and observations

Existing tests are the executable captures unless a separate data file is named.
They already construct synthetic inputs and assert outputs, persisted records,
event order and effect counts. Reuse those cases with the new owner rather than
creating a second reference implementation or copying every record into a golden
file. Historical native fixtures retain their original provenance; passing their
current TS/Go replays verifies that they remain applicable, not that they were
recaptured from this application revision.

### Authentication and profile isolation

[go-host.test.ts](../src/server/go-host.test.ts) replays the M0.4 predecessor
capture through real Go authentication and the private Node application, including
cookie adaptation, service/profile context and native conversation stores. The portable
[HTTP capture](../src/server/testdata/auth-profile-baseline.json) records seven
request/status/body pairs and login/logout cookie attributes and ordering.
Only random signed-cookie values are excluded; subsequent authenticated requests
prove the issued cookie works. Cookie attributes and distinct cookie names are sorted; successive updates to
the same cookie retain their order. Logout also clears the device cookie.

The scenario creates separate histories for two profiles, verifies service-token
and bearer access, browser precedence over a conflicting service user, rejection
of a forged selection cookie, authenticated profile switching, cross-profile
404s and signed-out admission. Remote/local peer facts pass through the current
runtime marker function; no proxy provenance protocol is invented. Invalid
internal requests stop before queue dispatch or filesystem access.
The current body reader also accepts the scenario's JSON strings without
requiring an application/json request header.

Reuse [auth-identity.test.ts](../src/lib/server/core/auth-identity.test.ts) for
login during identity repair, [native HTTP tests](../packages/core/auth_test.go)
for token/user precedence, and
[mobile-auth-recovery.test.ts](../src/lib/server/core/mobile-auth-recovery.test.ts)
for retained paired-device security observations. The real-browser
[mobile-web.e2e.ts](../src/server/mobile-web.e2e.ts) exercises QR/profile isolation,
handoff replay, logout and revocation with controlled tunnel transport.

### Chat/tool continuation

[Native foreground tests](../packages/core/domains/chat_foreground_test.go),
[steering tests](../packages/core/domains/chat_foreground_steering_test.go) and
[recovery tests](../packages/core/domains/chat_foreground_recovery_test.go)
exercise model/tool order, continuation, steering and missing-answer recovery
with controlled providers and canonical conversations. They verify application
execution, rather than a live model's choices.
[tool-checkpoints.test.ts](../src/lib/server/chat/tool-checkpoints.test.ts) and
[native delivery tests](../packages/core/domains/tool_delivery_test.go) cover
accepted job identities, recovered/paged results, profile ownership, observed
versions and continuation delivery. Native records remain authoritative.

[message-queue.test.ts](../src/lib/server/chat/message-queue.test.ts) additionally
reopens disk state around an accepted external action and asserts that recovery
polls its existing handle without submitting it again. Reuse the
[tool-result capture](../packages/conversations/testdata/tool-results-predecessor.json)
and [its TS replay](../src/lib/server/chat/tool-results-predecessor.test.ts)
for the result/checkpoint contract.
[Workflow runtime checks](../src/lib/server/tools/workflows/runtime.test.ts)
also keep failure-follow-up jobs in their originating repeat iteration. Their
controlled tool is released even if an assertion fails, so it cannot leak work
into the next case.

### Privacy

[privacy-recovery.test.ts](../src/lib/server/chat/privacy-recovery.test.ts)
actually replaces a native worker before/after publication, preserves per-user
unlock grants and revisions, and keeps access closed when an unlock has not
completed for its caller.
[privacy.test.ts](../src/lib/server/chat/privacy.test.ts) and
[inspector.test.ts](../src/lib/server/subconscious/inspector.test.ts) cover locked
projections and private inspection. The native
[privacy fixture](../packages/conversations/testdata/privacy-predecessor.json)
remains the policy/record reference.

[chat-privacy.e2e.ts](../src/server/chat-privacy.e2e.ts) exercises protection,
unlock, relock and public conversion in the shipped UI. The unauthorized,
cross-origin and cross-profile live checks in
[chat-send.e2e.ts](../src/server/chat-send.e2e.ts) cover transport exposure as well
as stored HTTP history. Do not substitute a correct storage filter for the live
application checks.
[subconscious-inspector.e2e.ts](../apps/clara-ui/scripts/check-system-bar.mjs)
also checks primary-account authorization and excludes private sessions from
ordinary listings, search, context and message APIs.

### Queue recovery

[message-queue.test.ts](../src/lib/server/chat/message-queue.test.ts) covers
acknowledged input/idempotency before inference, FIFO ordering, independent chats,
locked/busy queues, failed heads, cancellation and restart. Recovery reuses saved
transcript/run/action identities, retains accepted results and avoids duplicate
user messages. Damaged unrelated chats do not block healthy work.
[queue-invariants.test.ts](../src/lib/server/chat/queue-invariants.test.ts) and
[history-edits.test.ts](../src/lib/server/chat/history-edits.test.ts) retain newer
accepted input and the source-bound history cutoff.
[native job profile recovery](../packages/conversations/job_supervision_test.go)
checks resource reservations during failed profile discovery.

The native [queue capture](../packages/conversations/testdata/queue-predecessor.json)
is reused by TS/native comparisons. Browser queue/reload/closed-tab and lost-ack
cases are in [chat-send.e2e.ts](../src/server/chat-send.e2e.ts). Its controlled
HTTP model counts generations while Go executes the real queue and Markdown publication.

### Deletion

[session-deletion.test.ts](../src/lib/server/chat/session-deletion.test.ts)
keeps active/archived chat files until accepted work settles, shares cancellation,
retains files when external cancellation fails, and rejects late writes after
successful deletion. The effect counter must remain one.
[history-edits.test.ts](../src/lib/server/chat/history-edits.test.ts) checks
retained IDs, reactions, receipts, source guards and damaged-file isolation.

[media-deletion.test.ts](../src/lib/server/chat/media-deletion.test.ts) uses
synthetic files, a disposable configured backend directory and a stubbed HTTP
boundary. It checks shared derivatives, pending work, backend failure, retained
cleanup intent and idempotent repair. The real UI's message deletion and media
bulk/filter behavior are exercised by
[chat-send.e2e.ts](../src/server/chat-send.e2e.ts) and
[media-library.e2e.ts](../apps/clara-ui/scripts/check-media.mjs), respectively.

### Playbooks

Reuse the [manual HTTP run tests](../src/server/routes/api/playbooks/[id]/run/run.test.ts),
[queue-worker.test.ts](../src/lib/server/playbooks/queue-worker.test.ts),
[native nested records](../packages/playbook-runtime/nested_execution_test.go),
[native nested admission and execution](../packages/core/domains/playbook_nested_test.go),
[JavaScript application checks](../src/server/javascript-playbook.test.ts)
and [actual workflow recovery](../src/server/identity-seeds.e2e.ts)
and the native [resume](../packages/core/domains/playbook_resume_test.go) and
[helper cleanup](../packages/core/domains/playbook_helper_cleanup_test.go) tests.
They cover manual admission/deduplication, queue ownership, nested linkage,
editable JavaScript helpers, cancellation, final output and checkpoint reuse.
Some tests isolate the host with controlled callbacks; they are not all complete
HTTP-to-provider executions.

The [runner integration case](../src/lib/server/playbooks/runtime-files/runner.integration.test.ts)
retains a completed effect through a failed output commit and reopens native
storage without performing the effect again.
[playbook-pipeline.e2e.ts](../src/server/playbook-pipeline.e2e.ts) drives the real
model-facing tools through the durable queue, editable JS, temporary scripts,
controlled model HTTP and saved events. It asserts one model request and final
helper output. Native [queue/execution](../packages/playbook-runtime/testdata/queue-execution-predecessor.json)
and [nested](../packages/playbook-runtime/testdata/nested-execution-predecessor.json)
captures remain reusable alongside these application checks.

### Notifications

[native notification HTTP tests](../packages/core/notifications_test.go),
[system-channel.test.ts](../src/lib/server/notifications/system-channel.test.ts),
[recovery.test.ts](../src/lib/server/notifications/recovery.test.ts) and
[lifecycle.test.ts](../src/lib/server/notifications/lifecycle.test.ts) cover
publication/deduplication, profile/binding transfer, logout/revocation, retained
subscriptions/outcomes, worker loss and one runtime supervisor.

Native [delivery](../packages/conversations/notification_delivery_test.go) and
[worker replacement](../packages/conversations/notification_worker_test.go) tests
use controlled providers, count accepted sends and retain their outcomes through
publication failures/process replacement. They also cover damaged registries and
numeric-string normalization. The existing
[notification](../packages/conversations/testdata/notifications-predecessor.json)
and [provider](../packages/conversations/testdata/firebase-provider-predecessor.json)
captures supply the predecessor records/provider behavior.

[notifications.e2e.ts](../apps/clara-ui/scripts/check-notifications-live.mjs) loads the built Firebase
worker and injects a browser push through Chromium's test interface. It records
showNotification at the OS boundary, then proves logout suppresses another alert.
It does not send a real FCM notification or prove physical-phone display.

### Browser reconnect

[live_socket_test.go](../packages/core/domains/live_socket_test.go) exercises the real server WebSocket
protocol with controlled runs: replay cursors, ordering, acknowledged windows,
reset behavior, profile filtering and unsubscribe without aborting generation.
[live-client.test.ts](../apps/clara-ui/src/live-client.test.ts) supplies controlled
browser sockets and clocks for wake/reconnect, acknowledgement, missing-replay
reconciliation and playbook replay without another execution request.

[chat-send.e2e.ts](../src/server/chat-send.e2e.ts) connects the shipped browser to
real authenticated sockets and native transcript state. Offline/blackholed
transport, restart, expired replay and late snapshots must recover without a new
generation, duplicate text or resurrected history.
[run-stream.test.ts](../src/lib/server/chat/run-stream.test.ts) separately captures
HTTP NDJSON headers, heartbeat, replay and end markers. Viewer disconnect detaches
its subscription; explicit execution cancellation is a different action.

## Reproduce the baseline

Use Node 24.22.2 and the documented Go toolchain in a disposable checkout. Install
locked dependencies with `npm ci`. Do not copy another checkout's live-test config,
credentials or runtime data. Unit setup redirects the home through the existing
test harness; browser cases use their own temporary application roots and
controlled providers. Application configuration remains file based.
The optional Android fixture-holder test stays skipped unless explicitly
configured; it keeps a disposable server open for a separate wrapper test and
is not required behavior coverage here.
Asynchronous fixture waits allow for scheduler load without changing production
deadlines. [Interpretation recovery](../src/lib/server/playbooks/interpretation-recovery.test.ts)
waits for the interrupted native owner to exit before checking recovery; the
[automation timer case](../src/lib/server/automations/runtime.test.ts) still
asserts that its real timer fires no earlier than scheduled and exactly once.

Run the following from the checkout root. `npm test` builds the existing native
executables before the selected unit suites:

```sh
npm test -- src/lib/server/core src/lib/server/chat src/lib/server/subconscious src/lib/server/tools/jobs src/lib/server/tools/workflows src/lib/server/automations src/lib/server/playbooks src/lib/server/notifications src/server/go-host.test.ts src/server/local-service-request.test.ts src/server/live-source.test.ts src/server/routes/api/playbooks apps/clara-ui/src/live-client.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts src/server/chat-send.e2e.ts src/server/chat-privacy.e2e.ts src/server/mobile-web.e2e.ts src/server/playbook-pipeline.e2e.ts apps/clara-ui/native.e2e.ts
```

From the checkout root, run native fixture/recovery checks:

```sh
go -C packages/conversations test -race -count=1 ./...
go -C packages/playbook-runtime test -race -count=1 ./...
```

The HTTP capture is replayed by `go-host.test.ts`; it does not need a
capture service or generator. To inspect that small capture alone after building
native tools, run `npx vitest run src/server/go-host.test.ts`.
Do not automatically bless a mismatch: inspect the named TS source/caller and
compare actual responses first. Retain accepted fixes and explain intentional
contract changes when a later migration requires them.

## Scope and limits

These are controlled behavioral checks, not qualification of real models,
external calendars, FCM credentials, physical phones or devices. M1 must add its
actual front-door/direct comparison, process ownership and fault-boundary checks;
its proposed private bind/provenance headers do not exist in this predecessor.
Unmerged UI changes need their own baseline when integrated. This milestone does not invent them or freeze known
defects as required future behavior. Production deployment verifies revision,
health and served artifacts; it must not execute these synthetic effects against
live user data.

[tool-results-defects.test.ts](../src/lib/server/chat/tool-results-defects.test.ts)
deliberately contrasts older captured sources with corrected missing-job
recovery/cleanup behavior. Preserve those corrections; the historical resume
source is defect evidence, not the desired future contract. No runtime defect is
repaired by this milestone.
