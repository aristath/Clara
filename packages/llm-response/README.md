# LLM requests and responses

Go owns configured model/provider routing, request construction, foreground and
tool-agent loops, incremental SSE interpretation, steering and cancellation,
context-size and missing-answer recovery, provider errors, retries, rate-limit
waits, repetition protection, request normalization, system-message fallback,
model templates, discovery, aliases, and context/capability caches. Model capability rules are shared with
the browser through `model-capabilities.json`.

Each logical chat, agent or standalone model invocation uses one private request
pipe with streaming backpressure. Core acknowledges data callbacks before native
execution continues. Nested foreground turns execute directly in the same Go
process; there is no additional dispatcher or resource lease manager.
Closing or losing the pipe cancels inference; an interrupted invocation is never
replayed by process recovery. Explicit provider and repetition retries remain
part of that invocation. Regular connections retain their thirty-minute idle
limits; subconscious requests retain unlimited prefill waits and caller cancellation.

`ExecuteAgentWithRequest` uses the same native loop with a caller-owned physical
request capability. Playbook execution uses it to keep an admitted request alive
outside a replaceable Core process. Its existing invocation retains the prepared
round and response receipt, so restoring interpretation does not resend inference
or repeat accepted tools. The response worker's private pipe stays with that
physical owner; losing the pipe still cancels that request.

The supervised calculation process handles routing data, request previews,
visible-text projection and concurrent metadata reads. Metadata cancellation
cannot block pure calculations. Replacing this process can repeat a calculation
without replaying inference or application actions. Template editing stays with
the existing Go Core owner. There are no execution journals or new conversation
artifacts.

Existing native settings, conversation and tool-policy owners remain authoritative.
The retained application host supplies context materialization with its source
references, the physical tool registry and selected MCP handles, accepted job
receipts, live run checkpoints, chat persistence and UI delivery. The native loop
selects the permitted tool, pairs its result and decides continuation. Replacing
an invocation cannot replay a tool; accepted outcomes remain with their existing
job owner. TypeScript adapters use OpenAI message types without executing the SDK.

Filesystem work uses the shared storage package. Native HTTP/process tests and
consumer tests cover incremental delivery, provider failures, cancellation,
repetition recovery, discovery/cache behavior and application integration.
