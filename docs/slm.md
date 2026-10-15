# Small language model

`call_slm` sends text to Qwen3.5-2B MTP on the Intel Arc Pro B60. Use it for
any text task: comparison, writing, translation, classification, extraction,
or whatever a playbook needs. Each call receives only the supplied input.

## Tool contract

- `prompt`: required text to send to the model.
- `system_prompt`: optional system instruction, passed verbatim. None is injected
  when omitted.
- `max_tokens`: optional positive integer limiting generated tokens. When omitted,
  the native server default applies; there is no tool-specific 256-token cap.
- `temperature`: optional nonnegative sampling temperature. When omitted, the
  native server default applies.
- `thinking`: optional boolean, default `false` for speed. Set `true` to enable
  model thinking; separated reasoning is returned in `data.reasoning`.

Ask for any response format in the prompt. There is no `output_type`, JSON schema,
constrained decoding, parsing, repair, or validation of the model's answer.
Prose, CSV, JSON (including malformed JSON), whitespace, and empty answers pass
through unchanged. Token-limited answers are returned with `finish_reason: "length"`
instead of failing the call. The caller decides how to interpret the response.

Successful results have `ok: true` and `data` containing:

- `output`: the model's text, unchanged.
- `finish_reason`: the native completion reason, such as `stop` or `length`.
- `reasoning`: separated model reasoning, when present.
- `model`: `qwen3.5-2b-mtp`.
- `usage`: `prompt_tokens` and `completion_tokens`.
- `elapsed_ms`: server time including cold startup when necessary.

The runtime has the model's full native 262144-token (256k) context for input and
output in one slot, and accepts text inputs. Context overflow, unavailable GPU, and transport/runtime errors are
reported as errors. There is no automatic retry or fallback to the main model.

## Calling from a playbook

The task and response format belong in the caller's prompt:

```javascript
const result = await toolResult(
  "call_slm",
  {
    prompt: `Do these two paragraphs describe the same event? Explain briefly.

${process.env.firstParagraph}

${process.env.secondParagraph}`,
    max_tokens: 512,
    temperature: 0,
  },
  { durable: true },
)
if (!result.ok) throw new Error(result.text)
const answer = result.data.output
await finish({ ok: true, text: answer, data: { answer } })
```

Other prompts can ask for a poem, CSV, translation, or a short label. A JSON request
also returns text; the playbook chooses whether and how to parse it.

This invokes the tool directly without a main-model turn. The usual Playbooks
permission profile and checkpoint rules apply. See [playbooks](playbooks.md).
The tool uses synchronous `wait` execution and the shared host B60 resource.
It is also available through normal tool discovery in chat.

## GPU residency and cancellation

The service starts without loading model weights onto the GPU. The first call
starts the dedicated llama.cpp worker with all model layers on `SYCL0` and MTP
speculative decoding. It verifies that `SYCL0` is the B60; there is no CPU or
other-GPU fallback.

The worker remains warm for up to 60 idle seconds to serve bursts of calls.
Cold startup is included in `elapsed_ms` and can dominate a short response.
Clara's other B60 tools request release of an idle worker before executing when
`SLM_BASE_URL` is configured. An active inference is not interrupted by that request.
The native worker must exit before its GPU reservations are released.

Two existing host locks protect coexistence with image, speech, and video
workers: `~/qwen3-tts-b60/gpu.lock` and
`~/minimax-h3-b60/runtime/locks/0000:0e:00.0.lock`. Busy admission returns HTTP
409 before submitting inference. Direct calls outside Clara must respect these
locks and may request `POST /release` before media work.

Client cancellation or disconnect stops the native worker before admission is
released. A worker inherits the lock descriptors and has Linux parent-death
protection, so a supervisor crash cannot release admission while leaving its
native inference running. Inference has no fixed service or Core deadline. The
HTTP client permits
long-context prefill without a read/header timeout. Caller cancellation still
stops the worker. Model output has no tool-specific byte cap. Prompt caching
across requests is disabled.

## Provisioning and service

The pinned download is:

- Repository: `unsloth/Qwen3.5-2B-MTP-GGUF`.
- Revision: `e05864f8066d874d5f85aaff007ae57a2a7d1efe`.
- File: `Qwen3.5-2B-UD-Q8_K_XL.gguf`.
- Bytes: `2893114784`.
- SHA-256: `1eb01bfc3fbb04323e03fe6123d1d396f531474985b5d06e851ddf0522192f52`.

On `clara.local`, inside the `clara` toolbox:

```sh
bash ~/clara/scripts/provision-clara-slm.sh
```

The provisioner resumes downloads, verifies size, GGUF header, and SHA-256 before
renaming the partial file, and writes a download manifest beside the model in
`~/models/qwen3.5-2b-mtp/`. It installs an isolated Python environment under
`~/clara-slm-b60/`. It does not activate services or load the model.

The host must already provide the Intel oneAPI runtime and a compatible SYCL
llama.cpp build at `~/llama.cpp-sycl/build-fast-b60/bin/llama-server`.
`SLM_LLAMA_SERVER` can select another qualified binary. Upstream runtime builds
are separate from Clara's Node build.

After qualification, install and activate the user unit on the host:

```sh
install -m 644 ~/clara/systemd/clara-slm-b60.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now clara-slm-b60.service
curl --fail http://127.0.0.1:8897/health
```

The tracked Core unit supplies `SLM_BASE_URL=http://127.0.0.1:8897` inside the
toolbox and wants this service. Preserve other installed Core options when
adding this environment setting. The tool uses that URL by default; configuring
it explicitly also enables the media residency handoff.

The supervisor binds only loopback port 8897. Its private native worker uses
loopback port 8898. Health reports supervisor availability, resident state, and
busy state; it is not proof of a successful inference. Native startup and timing
logs live at `~/clara-slm-b60/llama-server.log`.

## Verification

Normal tool tests mock HTTP and never load a model. Python tests cover verbatim responses, caller controls, lock contention, cancellation cleanup, and idle release:

```sh
uv run --python 3.12 \
  --with fastapi==0.115.12 --with uvicorn==0.34.2 \
  --with httpx==0.28.1 \
  python -m unittest scripts/tests/test_clara_slm.py
```

The explicit host qualification runs real B60 inference, checks free-form prose,
CSV, token-limited partial output, context overflow, both shared locks,
cancellation, and recovery. Run it when the B60 is available:

```sh
python3 ~/clara/scripts/tests/live_clara_slm.py
```

Before restarting Core, inspect active work and follow [operations](operations.md).
Deployment acceptance must also invoke `call_slm` through Clara's running tool
or playbook path, rather than treating a direct backend probe as sufficient.

To qualify the full context through the running Core playbook path, run inside
its toolbox after the host is idle:

```sh
CLARA_SLM_FULL_CONTEXT=1 node scripts/tests/live_clara_slm.mjs
```

This checks the native worker has one 262144-token slot, tokenizes a chat prompt
near that limit, and verifies the completed Clara tool call reports the same
prompt-token count. It also runs the normal short playbook/chat and served-asset
checks. A full-context prefill can take minutes on the B60.
