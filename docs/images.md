# Image generation, editing, and attachments

Clara's Images capability uses Qwen-Image-2.1 UC INT8 ConvRot through the qualified
CUDA ComfyUI asynchronous service on the RTX 3090. The inference-router runs a
disposable GPU worker and restores the LLM after generation; see
[single GPU media handoffs](single-gpu-media.md). The client validates the CUDA
pipeline and RTX 3090 runtime before submitting a job.
[images.ts](../src/lib/server/tools/images.ts) owns model-facing tools;
[imagegen.ts](../src/lib/server/integrations/imagegen.ts) owns submission, polling,
backend checks, timeout, and cancellation.

## Tools and assets

The [generation playbook](generation-playbooks.md#household-entities-and-reference-planning)
keeps the `generate-clara-image` ID and accepts a scene prompt, optional native
`entities` array and style preset. Omitted entities default to Clara; named
people, dogs and mixed groups use their own owned identity-seed catalogs.
Automatic household references apply to domestic scenes even without Clara.
Explicit outside settings keep their location. Clara needs no manual media
search or reference IDs. Style and identity instructions are separated.

- `generate_image` requires a prompt and creates one new image, optionally
  conditioned on an ordered `reference_paths` list.
- `edit_image` requires `instruction` and at least one reference through
  `input_path` and/or `reference_paths`. When both are supplied, `input_path` comes
  first. It uses reference-image conditioning for a semantic edit or composition.
  It does not accept an img2img
  `strength` argument or a reference data URL.
- `attach_image` attaches an existing image from `path` or base64 `data_url`.
  Supply one source; if both are supplied, the current runtime uses `data_url`.
  Its optional filename and alt text apply to the chat attachment; they do not rename a reused library asset.
- `view_image` inspects an existing PNG/JPEG/WebP using Clara's conversational
  model, not the image generator. Supply exactly one local `path` (up to 32 MiB)
  or owned `asset_id`. Library paths reuse their specific asset. Other local paths
  and attachment data URLs reuse an owned byte-identical image by SHA-256 when its
  file is available. Otherwise the image is imported for durable chat/history delivery.
  Reuse preserves IDs, filenames, source, description, people, tags, and creation
  provenance. Concurrent first-time imports are shared within the current user's
  running service. Uploads and actual generation/editing still create their own assets.

## Using the tools as Clara

`attach_image` also defaults to async. Its initial `data.job_id` is a job
receipt; wait/inspect it before claiming attachment delivery. `view_image`
defaults to wait. The generation/editing defaults and follow-up are below.

Use `run_playbook` with `generate-clara-image` for named household subjects and
automatic identity/home references. Use `generate_image` for a direct generation
with a prompt and optional explicitly chosen references. Use `edit_image` when
the user asks to change an existing image. Use `view_image` to inspect pixels,
and `attach_image` to show an existing file without generating another image.
Discover the selected tool with `tool_search` if its schema is not exposed.

For example, the arguments to `edit_image` can be:

```json
{
  "instruction": "Keep the composition and character; change the mug to blue.",
  "input_path": "/absolute/path/to/image.png"
}
```

For a library asset, get its local `path` using
`media_get({"id":"owned-asset-id","fields":["id","path"]})`. Image-generation
reference fields take filesystem paths, not asset IDs or `/api/assets/...` URLs.
`view_image` takes the ID directly as `{"asset_id":"owned-asset-id"}` and returns
an image attachment for inspection on the next model turn; its text is not a
separate vision-model description.

Both generation/editing tools accept `width`, `height`, `steps`, `guidance`,
`seed`, `negative_prompt`, `sampler`, `scheduler`, `transparent_background`,
`reference_paths`, `filename`, and `alt`. `filename` names the saved PNG; `alt`
describes the attachment. `negative_prompt` defaults to empty text. The required
text field is `prompt` for generation and `instruction` for editing. `input_path`
is available only for editing. Do not supply an image count, strength, model ID,
or unlisted sampler controls.

Generation defaults to 1024×1024, 25 steps, guidance 1, and a fresh random seed
(`seed:-1`). Editing derives dimensions from the first reference, scaled down
without enlargement to an approximately 1024-pixel maximum edge and rounded to
32-pixel multiples. Explicit width/height override that calculation. Default
filenames are `generated.png` and `edited.png`; omitted `alt` uses the filename.

Generation and editing default to async tool jobs. An accepted job is pending,
not a completed image. Use `tool_job_status` or `tool_job_wait` with the returned
Clara job ID, and `tool_job_cancel` to cancel. Completed results contain the saved
attachment and `data.asset_id`, `data.url`, and backend `data.image_job_id`.
Do not call `attach_image` again merely to display an already returned attachment.

Completed tool image attachments, including generated images and MCP screenshots,
are sent as native pixel inputs on the next model turn and on history replay.
These provider-only observations do not create human messages in the transcript.
Rolling-context planning budgets image observations before materializing
image bytes for the retained messages. Audio attachments remain separate from image observations.
The router's model profiles and alias targets supply live capability reporting,
so `default` inherits vision and context information from its configured target.

Check each [tool schema](../src/lib/server/tools/images.ts) for exact required
fields. Reference paths can point to existing owned chat assets or accessible
files. Qwen-Image-2.1 supports up to ten ordered references; each accepts
PNG/JPEG/WebP up to the chat image upload limit of 32 MiB. Use `<image1>`,
`<image2>`, etc. to describe their roles, including identities, objects, style,
annotated regions or reference masks. Default editing dimensions approximately
preserve the first reference's aspect ratio with a maximum edge of 1024.

`transparent_background=true` adds the model's recommended RGBA instruction;
`false` requests an opaque image. Omit it to leave the choice to the prompt.
PNG output preserves the model's native alpha channel; a request does not
guarantee that every generated pixel has the intended transparency.

Generation defaults to 1024 × 1024, 25 Euler steps, the simple scheduler, guidance 1, and a random seed
(`-1`). Width/height must be multiples of 32 between 64 and 4096 and are checked
against the live backend's advertised bounds. The former one-megapixel cap is
removed, allowing the model's native 2K sizes. Steps accept positive native
32-bit integers; guidance accepts finite nonnegative values, and integer seeds
range from -1 to JavaScript's maximum safe integer. Optional `sampler` and
`scheduler` names are checked against the backend's capability lists. Defaults
are unchanged; larger images and reference sets need more memory and time.
Successful PNGs are saved as normal
user-owned assets and attached to the assistant's message independently of its
text, so clients display them on streaming, history, and replay.

## Backend configuration

`IMAGEGEN_BASE_URL` defaults to `http://127.0.0.1:1234`.
`IMAGEGEN_MODEL` defaults to `qwen-image-2.1-UC-int8_convrot.safetensors` and is checked before
submission. The default also requires the CUDA backend, `int8-convrot-cuda`
pipeline, RTX 3090 device identity, and recorded ComfyUI source provenance;
a mismatch fails before submission without model or runtime fallback.
`IMAGEGEN_TIMEOUT_MS` defaults to 1,800,000 (30 minutes including
queueing), with a one-hour maximum. Individual HTTP requests use a 30-second timeout.

Port 1234 is the media gateway and the native image adapter is private on 1235.
`clara-image.service` runs [clara-image-service.py](../scripts/clara-image-service.py)
with `CLARA_GPU_ROUTER_URL=http://127.0.0.1:8080`. The existing
`/sdcpp/v1/capabilities`, `/sdcpp/v1/img_gen`, job polling and cancellation contract
is retained for Core and the gateway. The router drains GPU inference and starts
a disposable CUDA ComfyUI worker on 8195 for each admitted image job, then
cleans it up and restores the LLM before returning. No image model remains
resident while idle. GPU selection belongs to the worker, which requires exactly
one CUDA RTX 3090; Core does not load another model copy or select a second GPU.
Speech, images and video share the router's exclusive GPU admission.
The gateway accepts requests up to 512 MiB so ten uploaded references fit without
the old 32 MiB combined-request restriction. Core checks the encoded request
size before submission. Activate the updated speech/image gateway together with
Core when deploying this change; its script runs separately from the web service.

The current runtime is `~/clara-media-cuda/image`, using ComfyUI from
`~/clara-media-cuda/ComfyUI` and Python from `~/clara-media-cuda/.venv`.
`runtime.json` records the reused weights, source provenance and CUDA device.
Per-job settings, reference hashes, workflow, CUDA device report, history and PNG
remain under this runtime. See [single GPU provisioning](single-gpu-media.md#provisioning-on-claralocal).

## Legacy B60 runtime and persistence

The retained B60 runtime is `~/qwen-image21-b60/int8-comfy`, independently copied
from the qualified benchmark runtime with [install-clara-image-int8.py](../scripts/install-clara-image-int8.py).
This installer verifies weight checksums and copies the loader and launcher;
it does not restart services or convert weights. Model links expose only the
selected diffusion model, encoder, projector, and VAE. `runtime.json` records
their checksums, the pinned container, loader, GPU and settings. Startup refuses
changed runtime files or weights. The launcher binds the GPU by PCI identity,
checks Intel B60 vendor/device IDs, and exposes only its render device.

The matched benchmark configuration is:

- Intel OmniXPU ComfyUI container image ID `29d8f9e66e0a553947b81a2656f8c8c3c673e75ac61463af62838a65cbf93db2`.
- A separate production tag, `localhost/clara-image-int8:qualified-20261013`; the launcher uses the immutable image ID, and removing the benchmark tag does not remove the production image.
- Qwen-Image-2.1 UC INT8 ConvRot safetensors, publisher revision `7959e658915f52274897fb573ffeda49de8dc16b`.
- Heretic Q8 GGUF text encoder with its F16 vision projector and BF16 Qwen 2.1 VAE.
- The model-card-compatible GGUF checkpoint reader from `leejet/ComfyUI-GGUF` commit `373048b8403a7820620065210a691263d4da0a61`; Intel kernel operations remain unchanged.
- Lossless Qwen prefix cache (`auto`, `default`), tiled VAE decode (512, overlap 64), reference resolution 0, and standard PyTorch cross-attention.
- 2 GiB VRAM reserve, no Comfy execution cache, dynamic VRAM/pinned memory/smart memory disabled, BF16 text encoder, and no previews.

Generation, editing, and comic picture scenes all use the same image tools and
backend. Explicit per-request dimensions, guidance, steps, seed, sampler and scheduler
remain supported; omission selects the qualified defaults. Asset provenance includes
the actual backend/model, effective guidance, sampler, scheduler and backend job ID.
Job settings, ordered reference hashes, workflow, XPU device report, runtime log,
container identity, history and terminal PNG remain in the production runtime.
Service restarts reconcile the labelled worker and fail interrupted jobs without
replaying them. GPU cleanup must finish before the gateway releases its reservation.

The old stable-diffusion.cpp launcher is retained only as an explicit rollback
artifact. It is not a fallback or the enabled image service. To roll back, drain
jobs, restore the saved unit/drop-ins and compatible Core model configuration,
then restart the image service and gateway together.

The timing and quality comparisons establish this pipeline as the preferred
speed/quality balance for tested image workloads. They do not resolve the shared
reference-composition and edit-texture limitations found across the top ten pipelines.

## Failures and cancellation

Explicit backend-busy admission responses are retried within the request's
deadline. Once accepted, generation is not submitted again; uncertain transport
failures are not an instruction to create a duplicate. Cancellation/timeouts
request cancellation. The adapter stops its own ComfyUI worker before reporting
`cancelled`. Until that terminal confirmation, the error preserves the job ID
and says it may finish in the background. A busy submission is not a successful queued job. Verify an accepted
job ID and terminal backend result before claiming success.

Web/Android use authenticated assets. Saved assets live in the originating user's directory. See
[chat](chat.md), [storage](storage.md), and [API](api.md#attachments-and-files).
