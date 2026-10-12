# Image generation, editing, and attachments

Clara's Images capability uses the resident Qwen-Image-2.1 native asynchronous
service. [images.ts](../src/lib/server/tools/images.ts) owns model-facing tools;
[imagegen.ts](../src/lib/server/integrations/imagegen.ts) owns submission, polling,
backend checks, timeout, and cancellation.

## Tools and assets

- `generate_image` requires a prompt and creates one new image, optionally
  conditioned on an ordered `reference_paths` list.
- `edit_image` requires `instruction` and at least one reference through
  `input_path` and/or `reference_paths`. When both are supplied, `input_path` comes
  first. It uses reference-image conditioning for a semantic edit or composition.
  It does not accept an img2img
  `strength` argument or a reference data URL.
- `attach_image` attaches an existing image from exactly one `path` or `data_url`.
- `view_image` inspects an existing PNG/JPEG/WebP using Clara's conversational
  model, not the image generator. Supply exactly one local `path` (up to 32 MiB)
  or owned `asset_id`; an asset ID reuses the saved image without another copy.

Completed tool image attachments, including generated images and MCP screenshots,
are sent as native pixel inputs on the next model turn and on history replay.
These provider-only observations do not create human messages in the transcript.
Compaction budgets them as images without reading or embedding image bytes in
summaries. Audio attachments remain separate from image observations.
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

Generation defaults to 1024 × 1024, 25 Euler steps, guidance 3, and a random seed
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
`IMAGEGEN_MODEL` defaults to `qwen-image-2.1-UC-Q8_0.gguf` and is checked before
submission. `IMAGEGEN_TIMEOUT_MS` defaults to 1,800,000 (30 minutes including
queueing), with a one-hour maximum. Individual HTTP requests use a 30-second timeout.

On the B60 deployment, port 1234 is the shared GPU gateway and the native image
backend is private on 1235. `qwen-image21-b60.service` belongs to the separately
provisioned image runtime, not a unit bundled in this repository. The existing
[configuration helper](../scripts/configure-b60-image-gateway.py) adapts that runtime.
GPU selection belongs to the service; Core does not load another model copy,
select a second GPU, or fall back to CPU/CUDA. The gateway rejects contention with
speech/image jobs before accepting another overlapping job. See [voice](voice.md).
The gateway accepts requests up to 512 MiB so ten uploaded references fit without
the old 32 MiB combined-request restriction. Core checks the encoded request
size before submission. Activate the updated speech/image gateway together with
Core when deploying this change; its script runs separately from the web service.

Capability sources: [Qwen-Image-2.1](https://github.com/QwenLM/Qwen-Image-2.1) and
[the installed native backend revision](https://github.com/leejet/stable-diffusion.cpp/blob/3f8527a46c54ecf4cb4ed6003da8e8982283c73c/docs/qwen_image_2.1.md).

## Failures and cancellation

Submissions and polls are not automatically resubmitted. Cancellation/timeouts
attempt to cancel queued jobs. Already-running native generation cannot be
interrupted; the error preserves the job ID and says it may finish in the
background. A busy submission is not a successful queued job. Verify an accepted
job ID and terminal backend result before claiming success.

Web/Android use authenticated assets. Saved assets live in the originating user's directory. See
[chat](chat.md), [storage](storage.md), and [API](api.md#attachments-and-files).
