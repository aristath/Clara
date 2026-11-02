# LLM response processing

Go owns reasoning-field interpretation, tool-call assembly, XML tool-call
recovery, repetition detection and cadence decisions, malformed-history
projection, role-rejection recognition, and streamed reasoning/source filtering.
Chat and the shared agent decoder retain their existing interpretation rules.
Equivalent numeric indexes are normalized; missing or unusable indexes continue
the current call rather than losing its fragments.

The interpreter is stateless. Each operation receives its input and any compact
lexical state, then returns the result and next state. Raw held text, the existing
bounded repeat tail, process-lifetime call IDs, and model transport stay with the
application. Worker replacement can repeat a calculation without replaying
inference, emitted text, callbacks, or actions. There are no native stream
registries, recovery journals, new chat artifacts, or application settings.

TypeScript retains SDK connections, HTTP rate-limit waits, timers, cancellation,
request retries, actual tool execution, and application notifications. Standard JSON
argument decoding stays at the application boundary so inspecting a stored
inner-thought source does not depend on the response worker. The pipe
uses Clara's existing supervised Go bridge. Ordinary streaming sends compact
state and new text rather than resending the accumulated response. Fast repetition
checks transfer the existing 4 KB tail; full checks retain their existing cadence.

The package reuses storage's ordered JSON and UTF-16 helpers. Captured fixtures
come from revision `9ec65215`, including incremental outputs at different chunk
boundaries. Native race tests and adapter tests cover damaged frames, parallel
calculations, worker loss, lost replies, and complete chat-turn projections.
