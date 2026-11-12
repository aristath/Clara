# Native application lifecycle

M5.10 is in progress; it is not released or marked complete.
TS predecessor: `0a099f6d721d214ab79f74bc0721b487dc9f610d`.

## Ownership being completed

| Responsibility          | Existing owner and remaining handoff                                                                                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Background startup      | Native queues, compactor, notification sender, cleanup and tool executor already implement their work. Core must start and recover them without Node readiness or supervision.                                              |
| Drain and shutdown      | Native admission freezes new roots while accepted parents finish. Dormant continuation notices remain canonical but do not own execution; retention must still protect them and unreadable inventories must block handover. |
| Media processing        | Existing Go media owner provides source guards, codecs and publication. Remove Node process/admission/cancellation and callback orchestration without opening a second catalogue.                                           |
| Identity seeding        | Existing identity owner provides serialized prepare/publication and recovery. Auth must call it directly and preserve deferred initialization.                                                                              |
| Native worker lifecycle | Go Core and the retained executor keep their separate live resources. Remove Node startup/supervisor dependencies and retain only currently used clients and build/test tooling.                                            |

All filesystem mechanics use `packages/storage`. Existing canonical records,
retained receipts and original observations remain authoritative. Scope includes
the M5 exit conditions; browser-policy and final operational-script cleanup remain
separately tracked by M6/M7.

## Implemented boundary

Core starts the existing chat queue, compactor, media cleanup, notification sender
and tool executor directly. Readiness handshakes share a cancellable startup
lifetime and are joined before shutdown; unavailable components retry without
preventing healthy components from starting. Full shutdown prevents late service
starts, including audio, recall, heartbeat and recurring device work.

Normal startup uses `.bin/core --run`; its Go supervisor recovers Core and the
retained executor independently. Development watches replace Core while preserving
the executor. Full shutdown pauses public admission, finishes the native drain,
then stops Core before its executor. The two production service units retain the
same separation. The Node application host, its fallback proxy, route modules and
service unit are removed. Remaining TS adapters serve current test/operator
callers and remain tracked by M6/M7.

The final HTTP adapters for queued chat, steering, playbook definition editing
and the primary-account inspector now compose existing Go owners. Cookie
identity controls inspector access independently of the effective service
profile. Accepted queued work and steering wait for the original live-run
observation rather than returning a premature failure during retention recovery.

Native media processing uses the existing prepared-write continuation and the
original physical execution receipt. Core retains the physical host, exact
result and catalogue observations before acknowledgement. The executor retains
child PID/birth and workspace controls before child admission and finishes exact
cleanup after a lost observer. Cleanup failures retain the original receipt;
replacing Core never replays the codec. TypeScript callers only send data and
explicit cancellation to that owner. Identity seeding also uses the existing
native prepared-write continuation.

Full drain quiesces new compaction inference while accepted summaries finish
canonical publication. Dormant tool-result completion notices remain unchanged
and protected from pruning, while useful execution still prevents handover.
Unreadable inventories continue to block a claimed successful drain.

## Review and validation in progress

The final source review round found no further issues in predecessor parity, isolated correctness,
whole-application integration or simplification. Integration, push and production
activation remain outstanding; this milestone is not complete.

The assembled native drain check finishes a controlled accepted codec, retires
its media continuation and prevents background services from reopening. Targeted
race checks also cover compaction publication, independent startup, native
recurring services, cleanup permission repair, cancellation and original-executor
loss. No production workload was run.

The current full unit run exposed incomplete disposable app copies, stale
fixture-path expectations and hidden later configuration edits. Reusing existing
disposable apps and including required scripts/docs corrected these failures:
92 affected checks and eight additional recovery checks passed, followed by 20
session-deletion, shell and attachment checks. The browser run passed 11 files and found two queue/retention failures in Chat.
After restoring the native wait for initial live-run retention, all 29 Chat
browser checks passed. Native assembled lifecycle checks passed with Node absent,
as did the original-executor cleanup, launcher ownership and full-drain checks.
A disposable run of the actual production launcher started both native roles with
an empty program PATH and completed its full shutdown with both original
children exited. Passing checks are retained; only affected checks repeat after
fixes.

The isolation review also prevented a competing launcher from controlling an
existing application. Startup refuses an already owned application or live
retained executor. Drain connections verify that the Unix listener belongs to a
child of the requesting supervisor before sending any command. Watch/recovery
continues to retain the original executor.

The simplification review reused the existing sorted playbook entries for both
HTTP and tool callers and removed the retired Node proxy-auth evaluator and its
direct Hono dependencies. Native transport, authentication and media checks retain
the meaningful permission coverage; route fixtures exchange trusted context as
data rather than reimplementing the old Node boundary.
