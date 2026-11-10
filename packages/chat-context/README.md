# Chat context preparation

The package owns editable template loading/rendering, token estimates, response
budgets, source/tool grouping, rolling selection, recollection projection,
archived reasoning, compact views and source/recipe hashes. Ordered JSON,
UTF-16 strings, special numbers and hashes use the shared storage value helpers.

Go Core composes these calculations with its existing conversations, settings,
identity, instructions, agenda, workspace and media owners. It gathers dynamic
context, reads canonical sources, prepares compact views, selects sources for
Songya recall, rechecks provenance, reselects and materializes only retained
media. Working memory and compaction records stay inside the single chat file.
Planning performs no media or workspace I/O.

The context package receives snapshots; application reads and provider calls
belong to Core. Its word counter loads the host ICU 78 word-break implementation,
preserving the deployed `Intl.Segmenter` language boundaries and existing
eligibility threshold. An unavailable segmenter retains original source views
and can be retried.

Remaining TypeScript adapters carry serializable data and restore object-identity
metadata. The execution host still supplies current tool definitions and selected
MCP handles, model metadata and later-milestone provider/physical callbacks.
Go's execution host owns live tool jobs, cancellation and resource leases.
No context failure dispatches a fallback TypeScript action.

The supervised `chat-context` executable remains for pure calculations with
actual callers. Its retries do not repeat model or tool calls. Go Core owns
assembly, recall and authorized attachment bytes through its private owner API.

`go test -race ./...` checks captured TypeScript predecessor outputs, request
framing, and damaged-request isolation. Adapter tests cover actual worker
replacement, metadata identity, inference outcomes, and complete chat flows.
The fixture baseline is repository revision `2ac9a99a`.

`testdata/message-projection-predecessor.json` captures 792 TypeScript cases
at `2c19d237`, including exact serialized planning/materialized messages and
reference metadata. Core tests replay these exact outputs. Consumer tests exercise actual native
owner replacement, lost replies and authorized media conversion, and prove
attachment bytes are absent from context requests.

Recalled evidence keeps its emitted text and placement. A changed record appends
a superseding version at the current interaction; tool-triggered updates stay
after that particular tool result even when its assistant row gains more calls.
Ranked omission retains earlier evidence. Songya's explicit known-record status
confirms withdrawals; uncertain refreshes retain the last evidence and disclose
the outage in the runtime suffix.
