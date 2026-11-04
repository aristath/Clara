# LLM requests and responses

Go owns model HTTP requests, incremental SSE decoding, cancellation, provider
errors, retries, rate-limit waits, repetition protection and healing, request
history normalization, system-message fallback, model templates, discovery,
aliases, and context/capability caches. Model capability rules are shared with
the browser through `model-capabilities.json`.

Each model invocation uses a private request pipe with streaming backpressure.
Core acknowledges application callbacks before native execution continues.
Closing or losing the pipe cancels inference; an interrupted invocation is never
replayed by process recovery. Explicit provider and repetition retries remain
part of that invocation. Regular connections retain their thirty-minute idle
limits; subconscious requests retain unlimited prefill waits and caller cancellation.

The supervised calculation process handles response interpretation, template
storage and concurrent metadata reads. Metadata cancellation cannot block pure
calculations. Replacing this process can repeat a pure calculation without
replaying inference or application actions. There are no execution journals or
new conversation artifacts.

Core owns settings and model selection, application prompts/context, authorized
tool execution, chat persistence, UI delivery and notifications. TypeScript uses
OpenAI message types during development and does not execute the SDK.

Filesystem work uses the shared storage package. Native HTTP/process tests and
consumer tests cover incremental delivery, provider failures, cancellation,
repetition recovery, discovery/cache behavior and application integration.
