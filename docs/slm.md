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

## Current deployment

The initial alias target is `qwen3.5-2b-mtp`, backed by
`~/models/qwen3.5-2b-mtp/Qwen3.5-2B-UD-Q8_K_XL.gguf` on the B60. Its router
configuration preserves the full 262144-token context, one slot, native F16 KV
cache, four CPU threads, flash attention, and three MTP draft tokens. Thinking
is disabled in that model's defaults and can be overridden per request.

The model sets `request_idle_timeout_secs: 0` in the router so long non-streaming
prefills are not cut off by the router's global watchdog timeout. Other models
retain their own timeout policy. `--sleep-idle-seconds 60` releases idle model
GPU memory; a media handoff stops the idle process to release its lock handles.

The pinned weights are unchanged: repository `unsloth/Qwen3.5-2B-MTP-GGUF`,
revision `e05864f8066d874d5f85aaff007ae57a2a7d1efe`, size `2893114784` bytes,
SHA-256 `1eb01bfc3fbb04323e03fe6123d1d396f531474985b5d06e851ddf0522192f52`.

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
