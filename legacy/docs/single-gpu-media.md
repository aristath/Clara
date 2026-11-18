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

Images belong to the standalone Image Workbench service. Clara calls its API
and keeps references to app-owned files. Its registered `image-workbench`
worker runs the app's accepted job inside the router's process group. The app
owns the disposable ComfyUI backend, accepted seed, output receipt and recovery.
Video retains its HTTP job service and current polling and cancellation.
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

## Configuration

Install and configure the standalone image app separately, including its private
model root, ComfyUI command, input/output directories, observer Python environment,
and router worker registration. It can reuse the existing CUDA model files and
ComfyUI installation without copies. See [image integration](images.md).

Video uses its own ComfyUI checkout and provisioned Python environment.
`python3 scripts/configure-single-gpu-media.py` configures its operator-owned
router worker and service drop-in while preserving other registered app workers.
It does not allocate GPU memory or restart services. Backend cleanup of existing
saved media remains available through the media library.

Update router worker configuration during a coordinated release, after accepted
inference and media have settled. Restart the router to load registered workers;
never restart it over useful accepted work. Core remains an API client and does
not own image configuration or worker scripts. CPU speech needs no GPU handoff.
