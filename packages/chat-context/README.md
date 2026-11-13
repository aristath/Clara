# Chat context preparation

The package owns editable template loading/rendering, token estimates, response
budgets, source/tool grouping, rolling selection, recollection projection,
archived reasoning, whole-message history and source/recipe hashes. Ordered JSON,
UTF-16 strings, special numbers and hashes use the shared storage value helpers.

Go Core composes these calculations with its existing conversations, settings,
identity, instructions, agenda, workspace and media owners. It gathers dynamic
context, reads canonical sources, projects whole-message history, selects sources for
Songya recall, rechecks provenance, reselects and materializes only retained
media. Working memory and accepted compaction records stay inside the single chat file.
Normal context assembly retains whole messages; summary publication recovery
does not introduce another history store.
Planning performs no media or workspace I/O.

The context package receives snapshots; application reads and provider calls
belong to Core. Its word counter loads the host ICU 78 word-break implementation,
preserving the deployed `Intl.Segmenter` language boundaries and existing
eligibility threshold. An unavailable segmenter retains original source views
and can be retried.

Core calls the context package directly. The retained execution host supplies
current tool definitions, selected MCP handles and accepted physical outcomes;
there is no calculation subprocess or TypeScript context adapter.

Controlled browser providers use the disposable Core test utility's finite
`--library tokenizer` command to call the same native estimator. That utility
owns no application store and performs no inference.

Native package and Core checks cover budgets, rolling selection, source
provenance, recall, materialization, recovery and cancellation. Browser checks
exercise the actual application and controlled providers.

Recalled evidence keeps its emitted text and placement. A changed record appends
a superseding version at the current interaction; tool-triggered updates stay
after that particular tool result even when its assistant row gains more calls.
Ranked omission retains earlier evidence. Songya's explicit known-record status
confirms withdrawals; uncertain refreshes retain the last evidence and disclose
the outage in the runtime suffix.
