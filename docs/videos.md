# Video generation

Two local tools use MiniMax H3 Ref2VA with the qualified Q4_K_M transformer and
Qwen3-VL encoder, ComfyUI and PyTorch CUDA on Clara's RTX 3090. The
inference-router owns GPU handoff and launches a disposable worker; see
[single GPU media handoffs](single-gpu-media.md). The client checks the existing
model and encoder identities and the CUDA backend before submission:

- `generate_video`: required `prompt`; optional ordered `reference_images`,
  `reference_videos` and `reference_audios`, with `reference_image` retained as a
  single-image shorthand. Output/sampling options include `duration_seconds`,
  `width`, `height`, `steps`, `guidance`, `negative_prompt`, `sampler`, `scheduler`,
  `seed` and `include_audio`. Reference controls are `reference_image_size` and
  `include_reference_video_audio`.
- `generate_clara_animation`: required action/setting `prompt`; optional
  generation and reference options as above. Clara's reference, identity,
  illustration style, anatomy and motion instructions are supplied automatically.
  Her image remains `<Picture 1>`; supplied images follow it.

Defaults are audio included, four seconds, 1024×608, five Euler steps, CFG 1, 24 fps and a fresh
random seed. Dimensions accept multiples of 32 from 32 to the installed ComfyUI
node limit of 16384; the former 622592-pixel wrapper cap is removed. Base H3 is
intended for approximately 768p, and larger canvases do not supply the separate
H3-Regenerate-2K model. Duration is 1–15 seconds in whole native 24 fps frames;
the trained range is approximately 4–15 seconds, with shorter previews cropped.
Steps are 1–10000 and CFG is 0–100, matching ComfyUI sampler ranges; integer seeds
use JavaScript's safe integer range. Sampler/scheduler names are validated against
the installed private runtime's source declarations before a job is accepted.
Defaults retain the previously qualified fast configuration. Audio adds
decoding and export work; longer clips and more steps also take longer and are
subject to the same memory/time limits.

## Choosing and calling a generator

For named household subjects, use `run_playbook` with `generate-clara-video`;
it selects the owned identity and home references automatically. Use
`generate_video` for direct scene generation, explicit image/video/audio
references, or a scene with no household identity. The legacy
`generate_clara_animation` tool always adds Clara's fixed profile reference;
it is not the playbook and does not select her references through `identity-seeds`.
Discover tools with `tool_search` when their schemas are not currently exposed.

For example, these are arguments to `generate_video`:

```json
{
  "prompt": "A paper boat drifts across a pond. Quiet water and distant birds.",
  "duration_seconds": 4,
  "width": 1024,
  "height": 608,
  "include_audio": true
}
```

All supported argument names are listed above. These tools do not take a model,
frame rate, first/last frame, filename, or arbitrary ComfyUI workflow argument.
`seed` must be an integer from 0 to `Number.MAX_SAFE_INTEGER`; omit it for a
fresh random seed (do not use the image tool's `-1` convention).

## Reference inputs

Reference entries accept absolute local paths (including normal `@/` and `~/`
expansion) or current-user asset IDs. The Ref2VA model supports up to nine images,
three videos, three standalone audio clips and twelve reference files total.
Clara's automatic image counts toward those limits, leaving eight extra images
and eleven extra files. The legacy `reference_image` precedes `reference_images`
(after Clara's automatic image when applicable).

Images accept PNG, JPEG and WebP. Video clips accept MP4, WebM, MOV and MKV;
audio clips accept WAV, MP3, FLAC, OGG and M4A. Each video/audio clip must be 2–15
seconds, and the video and standalone audio groups each have a 15-second total.
The service probes actual streams/durations, snapshots every source, normalizes
video to 24 fps and the native reference canvas, and audio to 32 kHz stereo.
Video soundtracks are included by default; set `include_reference_video_audio=false`
for visual-only video references. Output `include_audio=false` can still use
audio references; audio encoding then remains enabled but no output soundtrack
is decoded/exported. The transport accepts at most 512 MiB per encoded request.

Reference tags are one-based per type: `<Picture n>`, `<Video n>`, `<Audio n>`.
Embedded video soundtracks receive audio labels before standalone audio. The
service adds a catalog describing their ordering to the prompt. Reference
conditioning guides appearance, motion or sound; it does not anchor first/last
frames. That mode requires the separate FL2VA checkpoint, which these tools do
not load. Text-only generation remains available through `generate_video`.
`reference_image_size=match` is the existing low-memory default; `max` uses the
node's 2048-pixel short-edge reference limit for higher fidelity at greater cost.

The private ComfyUI reference node previously cropped video references to the
output clip length. Before launching its worker for video-reference jobs, the
service removes that specific crop, retaining a backup and rejecting unknown
source layouts. The node's native temporal grid alignment still applies.

## Clara's visual profile

The [generation playbook](generation-playbooks.md#household-entities-and-reference-planning)
keeps the `generate-clara-video` ID and accepts a prompt, optional native
`entities` array, style, duration, width, height and audio inclusion. Omitted
entities default to Clara; named humans, dogs and mixed groups use their own
identity-seeds catalogs. The shared planner allocates up to nine image slots,
including an automatic house reference for domestic scenes. Labels derive from
actual reference order. Style is shared; identity, anatomy and motion are scoped
to the requested subjects. Numeric defaults come from the existing visual
profile. It preserves scene text and uses references directly without an
intermediate image. The durable job system returns the saved MP4 and preview
through `read_playbook_run`.
[clara-visual-profile.json](../data/video/clara-visual-profile.json) contains the legacy `generate_clara_animation` tool's
versioned identity, style, anatomy, motion and defaults. The permanent reference
is `data/video/clara-reference.webp`, copied from the successful original take
and verified against the profile's SHA-256. Pose, gaze and expression follow the
requested action. Appearance/style consistency is instructed, not guaranteed by
the model. To revise the profile, increment its version and update the checksum
if replacing the reference. Existing jobs retain their original profile snapshot.

For comparison, arguments to the legacy `generate_clara_animation` tool are:

```json
{
  "prompt": "Sitting beneath an olive tree, Clara slowly lifts a glass of iced water and watches a butterfly pass.",
  "duration_seconds": 4,
  "include_audio": false
}
```

## Execution and delivery

Both tools default to durable background execution. The existing `tool_job_status`,
`tool_job_wait` and `tool_job_cancel` tools handle follow-up. They share
the compatibility resource key `host:gpu-b60` with image and speech tools,
including while an external video job is pending. That key is a logical lock;
actual GPU placement is CUDA on the RTX 3090. Completion attaches an owned playable MP4 to the originating chat;
web chat uses native video controls, and the Android source provides a Play video
action. Android changes require an updated APK.

The tool job ID is also the backend idempotency key. An interrupted Clara server
reconnects to that backend job without rereading a changed profile or resubmitting
inference. Backend restarts mark unfinished work unknown and stop identified
orphan workers; uncertain jobs are never regenerated automatically.

The lightweight [video service](../scripts/clara-video-service.py) listens only
on `127.0.0.1:8896`; `VIDEOGEN_BASE_URL` overrides the client address. In CUDA mode
it submits the workflow to the inference-router, which drains GPU inference,
starts the private ComfyUI worker on port 8196, verifies RTX 3090 CUDA placement,
cleans up and restores the LLM before returning. An occupied private ComfyUI
port rejects execution without attaching to another worker.

Use [single GPU provisioning](single-gpu-media.md#provisioning-on-claralocal)
to configure `clara-video.service` with `CLARA_GPU_ROUTER_URL` and its registered
CUDA worker. It reuses the existing `~/minimax-h3-b60/comfy-xpu` ComfyUI checkout,
private GGUF loader, model symlinks and verified FFmpeg under
`~/minimax-h3-b60/runtime/export/bin`. These historical path names do not select
an Intel GPU. Only the disposable worker uses `~/clara-media-cuda/.venv`;
no weights are downloaded or converted by the tools.

Each job saves its complete request/profile, prompt, reference snapshot, workflow,
runtime log, ComfyUI history, settings, frames, MP4 and report. Backend receipts
live in `comfy-xpu/video-jobs/<id>` and artifacts in `comfy-xpu/output/tool-<id>`.
The model's native frame grid is rounded up, then cropped to the requested
24 fps duration. Video streams/dimensions/frame count/duration and complete
decoding are checked before success. A preview is saved in Clara's media library.

`include_audio` defaults to `true` in both tools. The generated joint audio latents
are decoded using `minimax_h3_audio_vae_fp32.safetensors`, saved as lossless FLAC,
and muxed into the individual MP4 as AAC. Audio is cropped or padded to the exact
requested clip duration. Describe desired sounds, ambience, music or dialogue in
the same prompt. H3 generates its own voices; it does not use or guarantee Clara's
Higgs TTS voice. The audio VAE must be available in the private runtime's
`models/vae` directory; missing weights or audio output fail the job rather than
silently dropping requested audio.

Set `include_audio=false` to skip audio VAE loading, decoding and export and
produce a silent MP4. The transformer still samples joint audio latents internally.
Reference audio is encoded when supplied, independently of output audio mode. Each report records
the requested audio mode and verifies the corresponding presence or absence of
the MP4 audio track. Generation
stops after twenty minutes or below 1 GiB available host RAM. Cancellation stops
only the worker belonging to this job; the GPU reservation remains until shutdown.

The updated service advertises media capability API version 2 through `/health`.
Core rejects newly exposed settings before submission when an older service is
running. Deploy Core and restart `clara-video.service` together to activate these
options. These changes do not download FL2VA or H3-Regenerate-2K weights.
Model input limits come from the [MiniMax H3 model card](https://huggingface.co/MiniMaxAI/MiniMax-H3).
