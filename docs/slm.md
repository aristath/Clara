# Small language model

`call_slm` sends a normal OpenAI-compatible chat-completions request with
`model: "slm"` to inference-router. The router alias selects the actual model.
Clara contains no model-name allowlist, model path, context-size cap, or GPU
placement for this tool.

## Changing the model

Add or select a model in the inference-router dashboard, then point the `slm`
alias at its model ID. The next call uses that model. No Clara code change,
rebuild, restart, or playbook change is needed. The same alias is available to
other OpenAI-compatible clients through `/v1/models` and
`POST /v1/chat/completions`.

For example, update the alias through the router API:

```sh
curl --fail -X PUT http://127.0.0.1:8080/api/aliases/slm \
  -H 'Content-Type: application/json' \
  -d '{"alias":"slm","target":"your-registered-model-id"}'
```

The model's router configuration owns its context size, backend, default
sampling parameters, thinking settings, and speculative decoding. Configure
those for the selected model rather than copying another family's settings.

## Tool contract

- `prompt`: required text to send as the user message.
- `system_prompt`: optional system message, passed verbatim. None is injected
  when omitted.
- `max_tokens`: optional positive output-token limit.
- `temperature`: optional nonnegative sampling temperature.
- `thinking`: optional model-specific control, forwarded as
  `chat_template_kwargs.enable_thinking` only when supplied. Omit it to use
  the selected model's router defaults.

Ask for any response format in the prompt. The model's answer is returned as
text without JSON parsing, schema enforcement, trimming, or repair. Empty and
partial answers are successful responses. `data` includes `output`, the actual
backend `model`, `finish_reason`, elapsed milliseconds, and optional `usage`
and separated `reasoning` metadata. There is no model identity check and no
automatic retry or fallback to Clara's main model.

Clara imposes no inference deadline or output-byte cap. Input and output share
the selected model's context. Transport/backend failures remain errors. Caller
cancellation is forwarded to the router.
The usual [tool-result projection](tools.md#execution-and-retained-output) can
still show the conversation a bounded view of a large retained answer; follow
its result reference to read more instead of repeating inference.

## Configuration

`SLM_BASE_URL` optionally selects the OpenAI API base, including `/v1`. Otherwise
Clara uses its normal `llmBaseUrl` setting. `SLM_API_KEY` optionally supplies a
separate key; otherwise the normal `llmApiKey` setting is used. The model name
sent by the tool is always the stable `slm` alias.

The production Core unit sets `SLM_BASE_URL=http://127.0.0.1:8080/v1`.
The router owns model loading and unloading; the former dedicated
`clara-slm-b60.service` is disabled after cutover.

## Shared B60 access

The inference-router SYCL launcher acquires the same two host locks as Clara's
media workers and inherits them into the native process:

- `~/qwen3-tts-b60/gpu.lock`
- `~/minimax-h3-b60/runtime/locks/0000:0e:00.0.lock`

Before a new SYCL worker starts, it requests idle SYCL backend release. Router
request guards prevent an active inference from being interrupted. A busy
backend or media worker refuses admission. Native workers have parent-death
protection so a router crash cannot leave an untracked GPU owner.

Before a Clara media tool runs, `INFERENCE_GPU_RELEASE_URL` requests the same
idle release. Production uses
`http://127.0.0.1:8080/api/backends/sycl/release-idle`. This addresses the shared
compute backend, independently of the current `slm` alias target. An alias
switched away from the B60 therefore does not leave its former idle model
blocking media work. The tool itself assumes no GPU resource assignment.

## Deployment snapshot (2026-10-16)

This is an operator snapshot, not part of the tool contract. Inspect the router's
`GET /api/aliases` and `GET /api/models` for the current alias and model settings;
the alias can change without a Clara release. Do not choose tool arguments based
on this snapshot's model family or hardware.

The `slm` alias targets `qwen3.5-2b-mtp-q4`, backed by
`~/models/qwen3.5-2b-mtp/Qwen3.5-2B-UD-Q4_K_XL.gguf` on CPU.
The model's router configuration sets `cpu_only: true` and uses the native CPU
llama.cpp binary, six generation and batch threads, the full 262144-token
context, one slot, F16 KV cache, flash attention, and three MTP draft tokens.
Target and draft GPU offload are disabled. No B60 GPU admission or media lock
is needed for this model. Thinking defaults to disabled and remains overridable.

The model sets `request_idle_timeout_secs: 0` so long non-streaming prefills
are not cut off by the router watchdog. `--sleep-idle-seconds 60` retains the
existing idle-sleep policy.

The human, dog and home selectors in `identity-seeds` use this alias directly;
their orchestration resolves text selections to asset IDs and owns file writes.
Image and video generation inherit these selectors through `generation-references`.
Memory records are composed by the conversation model and written deterministically
through the [memory tools](memory.md); saving a memory does not call this SLM or
launch a second main-model summarization.

[Chat compaction](chat-compaction.md) also uses the configured `slm` alias for
best-effort shortening and ordinary-language fallback verification. It runs
incrementally in the background; model failures preserve original context.

## Calling from a playbook

```javascript
const result = await toolResult(
  "call_slm",
  {
    prompt: `Do these paragraphs describe the same event? Explain briefly.

${process.env.firstParagraph}

${process.env.secondParagraph}`,
    max_tokens: 512,
    temperature: 0,
  },
  { durable: true },
)
if (!result.ok) throw new Error(result.text)
await finish({ ok: true, text: result.data.output })
```

The same playbook continues to work after the router alias changes. See
[playbooks](playbooks.md) for normal permissions and checkpoint behavior.
`call_slm` does not inherit the chat transcript, SOUL/USER, tools, or a playbook's
`reasoning_effort`. Supply the evidence and instructions explicitly. Use its
`thinking` argument only when you intend to override the selected model's
thinking default. In ordinary chat, discover `call_slm`, then send the same inner
argument object directly; `toolResult` and `finish` are folder helpers, not
model-facing tools.

Inspect `data.output` and `data.finish_reason` before using the answer. A successful
transport response may still be empty or length-truncated. If the task requires
JSON, parse and validate it in your playbook rather than assuming the tool did so.

## Verification

Normal tool tests mock OpenAI responses, including alias changes across model
families, arbitrary output, partial answers, cancellation, and large inputs.
Router tests cover idle-only backend release, active request protection, and
per-model timeout policy.

Before a production release, inspect active work and follow
[operations](operations.md). The explicit acceptance script makes short real
inference calls through the router and Clara's playbook path:

```sh
node scripts/tests/live_clara_slm.mjs
```
