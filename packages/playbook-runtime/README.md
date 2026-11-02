# Playbook definitions, interpretation, and runtime storage

Go port of Clara's queue and execution-record storage. It preserves the existing
`~/.clara/playbook-runtime/` layout, checksummed JSON envelopes, allocation state,
queue ordering, deduplication, run/step/output/event interfaces, restart recovery,
and linked one-day retention. It reads existing TypeScript-written records directly.

The package also owns folder definitions, metadata patches, file editing, complete
copy-on-first-edit overrides, creation, and deletion. Markdown prompt files remain
ordinary sibling files; standalone Markdown definitions are not supported.

The package owns execution storage and its recovery timer. Effect execution,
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

Core also retains the native directory identity and committed metadata inventory.
A replacement worker restores this guard before executing a request, so missing
or replaced runtime storage cannot become an empty media-cleanup snapshot.
Reference discovery reuses metadata read during its cold load within that request.
Later requests read canonical records afresh; required files and directories are
still checked during traversal.
Normal replies carry acknowledged inventory changes; the complete inventory is
sent only when reconnecting. Restoring the original files allows cleanup to resume.
Loading also reconciles expected identities before admission: unavailable records
pause new admission, affected runs remain unclaimable, and healthy existing work
continues. The normal recovery timer clears those guards after repair; intentional
retention releases them through its existing expiration intents.
Unavailable retention storage is retried separately from healthy inventory reads
and admission. Expected missing identities remain protected until the original
records return or their retention intents can be verified. Explicit retention
operations report filesystem failures as retryable storage errors.
Retention keeps its existing `expired/` directories until Core acknowledges the
inventory removal, allowing a lost retention reply to recover after worker death.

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

`testdata/definitions-predecessor.json` captures 17 folder-file operations from
TypeScript at `fb03fbb8`, including the exact final file contents. The adapter
comparison keeps that behavior checked after removal of standalone Markdown.
Numeric metadata accepts equivalent numeric strings and stores canonical numbers.

Creation chooses an unused ID across files and folders in both definition roots.
Unpublished creation and copy stages are hidden and excluded from discovery.

## Validation and interpretation

The same native owner also normalizes and lints declarative definitions, expands
step-output, nested-item, and orchestrator-context templates, converts definitions into ordered execution
targets, interprets condition/list/JSON outputs, formats existing summaries, and
selects durable loop resume points. Typed tool arguments are prepared in one
request. Definition hashing reuses native normalization and source-file hashing.
The existing inline and folder metadata contracts retain their own rules.

These calculations are stateless. A lost worker or reply can repeat the calculation
without replaying a model request, tool, shell command, event, or completed step.
They run before write transactions where possible; normal record mutations validate
inputs in their existing operation. No second worker, transport, or replay journal
is needed. JavaScript retains effects, lifecycle, and pre-transport checks for values
that JSON cannot represent, such as cyclic objects or functions. Browser input
helpers and public server interfaces remain available.
Orchestrator contexts retain their ordered literal replacements and JavaScript
value serialization at the host boundary, including custom `toJSON` values.

The boundary preserves absent values separately from null, special numbers,
UTF-16 code units, and ordered JSON properties. Equivalent numeric strings at
numeric definition fields and explicit boolean spellings are normalized rather
than rejected. Existing limits and execution policy are unchanged.

Malformed structured output uses the [Go jsonrepair port](https://github.com/kaptinlin/jsonrepair)
of the previous JavaScript dependency. Fenced and embedded JSON retain their
existing candidate selection; lone surrogates are escaped before UTF-8 repair.
Unrepairable input keeps the host's original SyntaxError diagnostics.

`testdata/interpretation.json` freezes TypeScript results from `f7c316bf`, including
all step kinds, invalid definitions, nested references, JSON recovery, Unicode,
input serialization, execution ordering, hashing, and loop recovery decisions.
Adapter tests compare these through production calls and exercise actual worker
termination, lost replies, durable records, and shell/tool effects occurring once.
