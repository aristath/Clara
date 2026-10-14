# Small decision model

`call_slm` sends a self-contained text task to Qwen3.5-2B MTP on the Intel Arc
Pro B60. It is intended for quick playbook decisions, routing, classification,
and extraction. It does not use Clara's main conversational model, identity,
history, memories, tools, or media inputs.

## Tool contract

Required:

- `prompt`: task, evidence, and decision criteria; 1–48000 characters.

Optional:

- `system_prompt`: task-specific instructions; 1–8000 characters. Defaults to
  a concise decision assistant using the supplied evidence.
- `output_type`: `json` (default) or `text`.
- `json_schema`: a self-contained JSON Schema, at most 16000 serialized
  characters; requires JSON output. External references are rejected.
- `max_tokens`: 1–4096, default 256.
- `temperature`: 0–2, default 0. Greedy sampling is not an accuracy guarantee.

The dedicated context is 16384 tokens, including input and output. Character
limits do not guarantee that a prompt fits that token budget. Oversize contexts
fail rather than silently discarding evidence. Thinking is disabled. No vision
projector is loaded; this service is deliberately text-only.

Successful results have `ok: true` and `data` containing:

- `output`: the parsed JSON object or final text string.
- `model`: `qwen3.5-2b-mtp`.
- `usage`: `prompt_tokens` and `completion_tokens`.
- `elapsed_ms`: server time including cold startup when necessary.

JSON decoding is constrained by llama.cpp and parsed strictly. A supplied schema
also validates the completed object. There is no JSON repair. Empty answers,
truncated output, invalid JSON, and schema violations fail the call. They never
become an affirmative or negative verdict. HTTP/network failures are reported;
there is no automatic retry or fallback to the main model.

Structured output validates shape, not truth. Supply explicit decision criteria
and handle insufficient evidence deliberately. A short evidence explanation
before the verdict can help with decisions that need more than label selection.
Evaluate the model on the actual playbook's cases before relying on its judgments.

## Calling from a playbook

Use the structured helper so branching reads the actual output rather than
parsing the human-readable tool result envelope:

```javascript
const result = await toolResult(
  "call_slm",
  {
    prompt: `Decide whether the supplied evidence supports the claim.
Explain the evidence briefly before selecting supported, contradicted, or unknown.
Missing evidence means unknown.

Claim: ${process.env.claim}
Evidence: ${process.env.evidence}`,
    json_schema: {
      type: "object",
      properties: {
        reason: { type: "string", maxLength: 240 },
        verdict: {
          type: "string",
          enum: ["supported", "contradicted", "unknown"],
        },
      },
      required: ["reason", "verdict"],
      additionalProperties: false,
    },
    max_tokens: 128,
  },
  { durable: true },
)
if (!result.ok) throw new Error(result.text)
const decision = result.data.output
await finish({ ok: true, text: JSON.stringify(decision), data: { decision } })
```

This does not invoke the main model to choose the tool. The usual Playbooks
permission profile and checkpoint rules apply. See [playbooks](playbooks.md).
The tool defaults to synchronous `wait` execution and uses the shared host B60
resource. It remains available through normal tool discovery in chat.

## GPU residency and cancellation

The service starts without loading model weights onto the GPU. The first call
starts the dedicated llama.cpp worker with all model layers on `SYCL0` and MTP
speculative decoding. It verifies that `SYCL0` is the B60; there is no CPU or
other-GPU fallback.

The worker remains warm for up to 60 idle seconds to serve bursts of decisions.
Cold startup is included in `elapsed_ms` and can dominate a short decision.
Clara's other B60 tools request release of an idle worker before executing when
`SLM_BASE_URL` is configured. An active judge is not interrupted by that request.
The native worker must exit before its GPU reservations are released.

Two existing host locks protect coexistence with image, speech, and video
workers: `~/qwen3-tts-b60/gpu.lock` and
`~/minimax-h3-b60/runtime/locks/0000:0e:00.0.lock`. Busy admission returns HTTP
409 before submitting inference. Direct calls outside Clara must respect these
locks and may request `POST /release` before media work.

Client cancellation or disconnect stops the native worker before admission is
released. A worker inherits the lock descriptors and has Linux parent-death
protection, so a supervisor crash cannot release admission while leaving its
native inference running. Calls have a 110-second service deadline and a
120-second Core request deadline. Prompt caching across requests is disabled.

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

Normal tool tests mock HTTP and never load a model. Python tests cover schema
validation, lock contention, cancellation cleanup, and idle release:

```sh
uv run --python 3.12 \
  --with fastapi==0.115.12 --with uvicorn==0.34.2 \
  --with httpx==0.28.1 --with jsonschema==4.23.0 \
  python -m unittest scripts/tests/test_clara_slm.py
```

The explicit host qualification runs real B60 inference, checks English and
Greek decisions, text output, truncation failure, context overflow, both shared
locks, cancellation, and recovery. Run it when the B60 is available:

```sh
python3 ~/clara/scripts/tests/live_clara_slm.py
```

Before restarting Core, inspect active work and follow [operations](operations.md).
Deployment acceptance must also invoke `call_slm` through Clara's running tool
or playbook path, rather than treating a direct backend probe as sufficient.
