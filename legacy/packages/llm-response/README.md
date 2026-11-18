# LLM requests and responses

Go owns configured model/provider routing, request construction, foreground and
tool-agent loops, incremental SSE interpretation, steering and cancellation,
context-size and missing-answer recovery, provider errors, retries, rate-limit
waits, repetition protection, request normalization, system-message fallback,
model templates, discovery, aliases, and context/capability caches. Model capability rules are shared with
the browser through `model-capabilities.json`.

Core calls the native request and agent loops directly. Provider streams retain
incremental delivery, backpressure and cancellation. Interrupted foreground
invocations are not replayed by process recovery; explicit provider and
repetition retries remain part of the original invocation. Regular connections
retain their thirty-minute idle limits; subconscious requests retain unlimited
prefill waits and caller cancellation.

`ExecuteAgentWithRequest` uses the same native loop with a caller-owned physical
request capability. Playbook execution keeps an admitted request with the
retained executor, outside the replaceable Core process. Its existing invocation
retains the prepared round and response receipt, so restoring interpretation
does not resend inference or repeat accepted tools.

Routing, request previews, visible-text projection and metadata use direct Go
calls. Template editing stays with the existing Go Core owner. The obsolete
calculation worker and Node request/ack pipe are removed; no replacement
transport or execution journal is introduced.

Existing native settings, conversation and tool-policy owners remain authoritative.
The retained application host supplies context materialization with its source
references, the physical tool registry and selected MCP handles, accepted job
receipts, live run checkpoints, chat persistence and UI delivery. The native loop
selects the permitted tool, pairs its result and decides continuation. Replacing
an invocation cannot replay a tool; accepted outcomes remain with their existing
job owner. Controlled TypeScript provider fixtures use OpenAI types only as test tooling.

Filesystem work uses the shared storage package. Native HTTP/process tests and
consumer tests cover incremental delivery, provider failures, cancellation,
repetition recovery, discovery/cache behavior and application integration.
