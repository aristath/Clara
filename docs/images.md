# Image generation, editing, and attachments

Clara's Images capability uses the resident Qwen-Image-2.1 native asynchronous
service. [images.ts](../src/lib/server/tools/images.ts) owns model-facing tools;
[imagegen.ts](../src/lib/server/integrations/imagegen.ts) owns submission, polling,
backend checks, timeout, and cancellation.

## Tools and assets

- `generate_image` requires a prompt and creates one new image.
- `edit_image` requires `instruction` and a reference `input_path`; it uses
  reference-image conditioning for a semantic edit. It does not accept an img2img
  `strength` argument or a reference data URL.
- `attach_image` attaches an existing image from exactly one `path` or `data_url`.

Check each [tool schema](../src/lib/server/tools/images.ts) for exact required
fields. Reference paths can point to existing owned chat assets or accessible
files. References accept PNG/JPEG/WebP up to 20 MiB. Default editing dimensions
approximately preserve reference aspect ratio with a maximum edge of 1024.

Generation defaults to 1024 × 1024, 25 Euler steps, guidance 3, and a random seed
(`-1`). Width/height must be multiples of 32 between 256 and 1536, with a total
maximum of 1,048,576 pixels. Steps are 1–50. Successful PNGs are saved as normal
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

## Failures and cancellation

Submissions and polls are not automatically resubmitted. Cancellation/timeouts
attempt to cancel queued jobs. Already-running native generation cannot be
interrupted; the error preserves the job ID and says it may finish in the
background. A busy submission is not a successful queued job. Verify an accepted
job ID and terminal backend result before claiming success.

Web/Android use authenticated assets; the terminal can open image attachments in
the host viewer. Saved assets live in the originating user's directory. See
[chat](chat.md), [storage](storage.md), and [API](api.md#attachments-and-files).
