# Playbook definitions and execution

Owns Clara's playbook definitions, execution coordination, queue and execution records. It preserves the existing
`~/.clara/playbook-runtime/` layout, checksummed JSON envelopes, allocation state,
queue ordering, deduplication, run/step/output/event interfaces, restart recovery,
and linked one-day retention.

The package also owns folder definitions, metadata patches, file editing, complete
copy-on-first-edit overrides, creation, and deletion. Markdown prompt files remain
ordinary sibling files; standalone Markdown definitions are not supported.

Go Core composes one definition engine for editors, registry/schema discovery,
tool metadata and content hashes. The execution store and supervisor remain
separate owners. Positive directory/file observations travel as opaque
`definitionSources` through the surviving host. Missing known copies become
repair entries rather than bundled defaults; healthy definitions remain usable.
Canonical edits can repair individual files independently. Hashing observes the
actual source extensions, including nested helpers.

Deletion retains its native before-image before publication. Folder deletion
retires the original into the existing hidden temporary-directory format before
recursive cleanup. Recovery finishes that original deletion while preserving a
newer replacement and its observations. Shared storage supplies identity checks;
this owner supplies authorization and source invalidation. Other definition edits
retain their existing non-replayed uncertain-outcome behavior.

The package owns execution storage, sequencing, branches, loops, checkpoints,
run admission, queued-run preparation and recovery decisions. Go Core composes model/tool callbacks and live execution. The existing physical
call host retains process and transport handles until publication is acknowledged. Permissions and tool-job protection use their
existing owners. Device pairing remains independent of execution storage.

Core uses the existing supervised pipe bridge and synchronous callback interface.
The native writer stages callback changes, prepares one immutable redo operation,
and commits it atomically. A failed publication or lost reply retries that same
operation while preserving the callback result, without repeating an external
action or allocating another event ID. Native replay and damaged-record isolation
keep accepted work recoverable.

The adapter retains unpublished operations and deferred-recovery descriptions in
memory. A replacement worker restores those guards before admitting or claiming
work. Verified completion releases retained copies; repaired or already recovered
records clear deferred guards. Recovery uses the existing record and checkpoint formats.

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
store worker. The runtime uses the existing service, configuration, storage
formats and model selection.

`testdata/predecessor.json` captures 1,104 observable operations from the original
TypeScript implementation, including exact final record checksums and allocation
state. Native tests also exercise interrupted initialization, partial publication,
overlapping pending operations, idempotent retry, interrupted physical deletion,
selective event reads, and active-queue polling. TypeScript integration tests cover
the real native owner, callback retry, lost replies, runner resumption, automatic
recovery, and retention.

`testdata/definitions-predecessor.json` captures 17 folder-file operations from
TypeScript at `fb03fbb8`, including the exact final file contents. The adapter
comparison checks the exact metadata and file contents.
Numeric metadata accepts equivalent numeric strings and stores canonical numbers.

Creation chooses an unused ID across files and folders in both definition roots.
Unpublished creation and copy stages are hidden and excluded from discovery.

## Execution

The native execution cursor owns the next step, branch, loop iteration and output.
Go Core composes its callbacks, timers, cancellation and acknowledged continuation.
The existing physical-call host retains completed capability replies across Core
replacement. Repeating a transition reuses the original invocation and receipt.

Canonical records and stream publication precede acknowledgement of a completion.
Only then can the native owner remove checkpoints or advance durable markers.
Cancellation drains accepted calls and saves returned results before closing.
Physical aborts work while Core reconnects. The existing queue supervisor remains
its sole dispatcher until the M4.5 handoff.

Durable structured effects and script helpers share plain string-map checkpoints in
`.work`. Confirmed outputs replay, undispatched work can continue, and uncertain
calls retain their intents instead of blindly repeating effects. Durable jobs
and nested runs continue through their existing stable ids and result receipts.
All checkpoint reads, publication, directory creation and deletion use shared
storage. Cleanup retains useful or damaged checkpoints regardless of age.

Frozen execution fixtures from `e716e6c8` cover 23 complete execution traces,
7 complete runner-record traces, 12 queued-run outcomes and 11 nested-run outcomes.
The integration checks use actual native records and controlled host capabilities.
Recovery checks cover failed publication, lost replies, actual worker replacement,
output storage repair, cancellation and safe restart boundaries.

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
inputs in their existing operation. Core retains physical capability calls and
pre-transport checks for values that JSON cannot represent, such as cyclic objects
or functions. Browser input helpers and public server interfaces remain available.
Orchestrator contexts retain their ordered literal replacements and JavaScript
value serialization at the host boundary, including custom `toJSON` values.

The boundary preserves absent values separately from null, special numbers,
UTF-16 code units, and ordered JSON properties. Equivalent numeric strings at
numeric definition fields and explicit boolean spellings are normalized rather
than rejected. Configured limits and supported step kinds are preserved.

Malformed structured output uses the [Go jsonrepair port](https://github.com/kaptinlin/jsonrepair)
for structured model output. Fenced and embedded JSON retain their
existing candidate selection; lone surrogates are escaped before UTF-8 repair.
Unrepairable input keeps the host's original SyntaxError diagnostics.

`testdata/interpretation.json` freezes TypeScript results from `f7c316bf`, including
all step kinds, invalid definitions, nested references, JSON recovery, Unicode,
input serialization, execution ordering, hashing, and loop recovery decisions.
Adapter tests compare these through production calls and exercise actual worker
termination, lost replies, durable records, and shell/tool effects occurring once.

## JavaScript execution

The `javascript` package evaluates editable playbooks and helper modules with
Goja. It supplies the filesystem, path, SHA-256, random, process, Buffer, URL,
timer and HTTP operations used by bundled and configured workflows. Shared
storage performs file operations; the existing process owner runs physical
commands. ES modules are transformed in Go. No Node subprocess evaluates them.

Core's `--javascript-playbook` utility holds one root VM and sends lazy callback
requests to the native playbook owner. `--javascript-module` runs standalone
helpers before opening application configuration or stores. These are modes of
the same executable, with no additional service or queue. The physical-call host
keeps the original processes and unanswered preparation requests alive across
Core replacement. JavaScript values stay opaque between the two Go endpoints.

Go Core retains permissions, invocation identities, checkpoints and canonical
publication. It saves an original helper frame before its intent, then prepares
arguments only after ruling out cached replay. Old uncertain intents without an
original invocation remain protected from automatic repetition. Returned outputs
are saved before child receipts retire. Cancellation drains accepted callbacks;
module process cleanup includes child sessions explicitly owned by that helper.

Console output uses acknowledged pages for backpressure, without a total-event
limit or another durable journal. The root VM retains the last helper output,
including a structured finish result, until its original process receipt is
acknowledged. M4.4 owns media provider orchestration and M4.5 the remaining queue
supervisor.

## Bundled preparation helpers

The `helpers` package supplies image/video preparation, Krea2 selected-definition
snapshots, reference planning and identity selection. Editable JavaScript workflows
call `run("native:image")`, `native:video`, `native:references` or `native:identity`.
Core's `--playbook-helper` utility runs these operations through the same retained
physical process and checkpoint boundary. It starts no application store, queue
or service. Filesystem work uses shared storage; custom pipeline descendants use
the existing process owner. Recipes, catalogs, templates, registry overrides and
saved generation inputs retain their existing formats and authority.

Native tests replay all 19 immutable Node helper captures, including customized
image/video reference planning. Direct differential tests compare Krea preparation
and snapshots, numeric-looking reference IDs and Unicode label whitespace with
the pinned source. Retired helper sources and sibling bytes live only in
`javascript/testdata/helpers-node-sources.json`; expectations retain their original
provenance. Existing application tests exercise the Go utilities directly.
