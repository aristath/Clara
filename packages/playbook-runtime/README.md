# Playbook runtime storage

Go port of Clara's queue and execution-record storage. It preserves the existing
`~/.clara/playbook-runtime/` layout, checksummed JSON envelopes, allocation state,
queue ordering, deduplication, run/step/output/event interfaces, restart recovery,
and linked one-day retention. It reads existing TypeScript-written records directly.

The package owns storage and its recovery timer. Playbook definitions, execution,
model/tool calls, live streams, run logs, orchestrator checkpoints, permissions,
and tool-job protection remain with their existing owners. Device pairing remains
independent of execution storage.

Core uses the existing supervised pipe bridge and synchronous callback interface.
The native writer stages callback changes, prepares one immutable redo operation,
and commits it atomically. A failed publication or lost reply retries that same
operation while preserving the callback result, without repeating an external
action or allocating another event ID. Native replay and damaged-record isolation
retain the predecessor's recovery behavior.

The adapter retains unpublished operations and deferred-recovery descriptions in
memory. A replacement worker restores those guards before admitting or claiming
work. Verified completion releases retained copies; repaired or already recovered
records clear deferred guards. No additional persistent files are introduced.

Build with `npm run playbooks:build`; check with `npm run playbooks:check`.
`npm run go:check` runs race tests and vet across all local Go modules, including
shared storage. Go source and module changes also trigger the pre-commit checks.
`.bin/playbook-runtime` accepts newline-delimited requests through the existing
store worker. There is no new service, configuration path, database, index file,
model setting, or policy limit.

`testdata/predecessor.json` captures 1,104 observable operations from the original
TypeScript implementation, including exact final record checksums and allocation
state. Native tests also exercise interrupted initialization, partial publication,
overlapping pending operations, idempotent retry, interrupted physical deletion,
selective event reads, and active-queue polling. TypeScript integration tests cover
the real native owner, callback retry, lost replies, runner resumption, automatic
recovery, and retention.
