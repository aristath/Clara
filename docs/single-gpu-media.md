# Single GPU media handoffs

On Clara's RTX 3090, the inference-router owns GPU scheduling for Qwen, images,
MiniMax H3 video. Every app must use router port 8080 for LLM
inference. Private backend ports are implementation details.

A media request waits for active GPU inference and streaming responses to drain.
New GPU requests without a CPU fallback queue in the router, including calls
from other apps. CPU inference runs independently alongside media.
The router stops the LLM process group, verifies that its workers exited, and
runs one registered media worker. It kills/reaps the media process group before
restoring the `default` LLM through its normal readiness check. Only then does
it release the queued requests and return the media result. CPU speech and
ASR run independently without unloading the LLM.

The router alias editor has an optional **Fallback during media generation**
selector. When a CPU fallback is configured, new requests can use that model
while media is draining, generating or restoring the GPU model. Each request
stays on its chosen model through the end of its response.
Only CPU-only GGUF models and aliases resolving to them can be selected. The
fallback receives the full request, so its context and modality limits apply.
There is no automatic truncation, retry or replay.

Images execute their configured playbook scripts through a durable Core job;
there is no image HTTP service. The registered `image` worker executes the
playbook's frozen script through `scripts/clara-playbook-worker.py`. Krea2 owns
its disposable ComfyUI child. Video retains its HTTP job service and existing
polling and cancellation. Workers remain inside the router's process group.
Qwen speech runs in a separate CPU service with streaming playback; see
[the speech runtime](qwen-tts-runtime.md).

`GET http://127.0.0.1:8080/api/gpu` reports the phase, queue counts and recovery
error. Failed/cancelled media still triggers cleanup and Qwen restoration. If
restoration cannot be confirmed, GPU requests without a usable CPU fallback
fail explicitly with HTTP 503. CPU routes and configured fallbacks remain usable.
After fixing the reported cause, `POST /api/gpu/recover` verifies cleanup and
restores Qwen before reopening inference. Never clear a process checkpoint by
hand while a worker could still be alive. Client timeouts/disconnects cancel
waiting work. Requests are not retried or replayed automatically; live HTTP
requests cannot survive a router restart. Clients need timeouts that include
queue time, media generation and the Qwen reload.

## Provisioning on clara.local

Keep `~/qwen38-27b-rtx3090/venv` unchanged. The separate media Python environment
is `~/clara-media-cuda/.venv`. The qualified image ComfyUI source is copied from
container image `29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2`
to `~/clara-media-cuda/ComfyUI`; do not run its Intel-only OmniXPU plugin on CUDA.
Krea2 weights and custom nodes are provisioned from its verified bundle by the
image playbook's `krea2-provision.py`. Weight selection and verification belong
to that implementation. Historical image stores remain available for saved-media
migration and explicit deletion cleanup.
Video reuses its existing ComfyUI checkout, GGUF models and reference inputs.
Only its disposable worker uses the CUDA environment.

Inside the Clara toolbox, provision Python 3.12 with:

```sh
uv venv --python 3.12 ~/clara-media-cuda/.venv
uv pip install --python ~/clara-media-cuda/.venv/bin/python \
  torch==2.13.0 torchvision==0.28.0 --index-url https://download.pytorch.org/whl/cu130
uv pip install --python ~/clara-media-cuda/.venv/bin/python \
  -r ~/minimax-h3-b60/comfy-xpu/ComfyUI/requirements.txt \
  transformers==5.5.0 accelerate==1.12.0 soundfile==0.13.1 \
  fastapi==0.142.2 uvicorn==0.54.0 httpx==0.28.1 websockets==15.0.1 gguf
# Match the already qualified CUDA audio extension without downgrading Torch.
uv pip install --python ~/clara-media-cuda/.venv/bin/python --no-deps \
  torchaudio==2.11.0 --index-url https://download.pytorch.org/whl/cu130
```

Commit and push router changes from the workstation's `~/inference-router`
first. Pull and build that revision on Clara. Deploy the Clara adapter revision
before configuring workers. Run `python3 scripts/configure-single-gpu-media.py`
on the host to write the operator-owned `~/.config/inference-router/media.json`
and install service units. This step does not allocate GPU memory or restart
services. Worker timeouts apply after GPU admission; queued inference remains
in the router, with socket backpressure before buffering large prompt bodies.

For cutover, stop/disable the old `clara-media-b60.service` and
`qwen-image21-b60.service`, reload user systemd, restart inference-router, and
enable/start `clara-video.service`. The retired `clara-image.service` must remain disabled;
image generation now runs through the playbook. Speech uses
`qwen3-tts-cpu.service`; the former `clara-media.service` is retired.
The Core service drop-in removes the old idle-SYCL release call; GPU ownership
now belongs entirely to the router. Restart Core after it finishes its active
turn. Verify a real image/video output while another client sends an LLM request,
then verify the LLM answers after restoration. CPU speech needs no GPU handoff.
