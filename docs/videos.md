# Video generation

Two local tools use MiniMax H3 Ref2VA with the qualified Q4_K_M transformer and
Qwen3-VL encoder, ComfyUI and Intel PyTorch XPU on Clara's Arc Pro B60:

- `generate_video`: required `prompt`; optional `reference_image`,
  `duration_seconds`, `width`, `height`, `steps`, `seed`, `include_audio`.
- `generate_clara_animation`: required action/setting `prompt`; optional
  `duration_seconds`, `seed`, `include_audio`. Clara's reference, identity, illustration style,
  anatomy and motion instructions are supplied automatically.

Defaults are audio included, four seconds, 1024×608, five Euler steps, CFG 1, 24 fps and a fresh
random seed. Generic dimensions must be multiples of 32 and total at most 622592
pixels; duration is 1–10 seconds in whole 24 fps frames. Steps are 1–30. The
video settings follow the previously qualified fast configuration. Audio adds
decoding and export work; longer clips and more steps also take longer and are
subject to the same memory/time limits.

`reference_image` accepts an absolute local image path (normal tool path expansion
also supports `@/` and `~/`) or a current-user image asset ID. References must be
PNG, JPEG or WebP, at most 20 MiB. Reference conditioning supplies appearance,
rather than forcing the image to be the first frame. Text-only generation is
available by omitting the reference. The tool inserts `<Picture 1>` when needed.

## Clara's visual profile

[clara-visual-profile.json](../data/video/clara-visual-profile.json) contains the
versioned identity, style, anatomy, motion and defaults. The permanent reference
is `data/video/clara-reference.webp`, copied from the successful original take
and verified against the profile's SHA-256. Pose, gaze and expression follow the
requested action. Appearance/style consistency is instructed, not guaranteed by
the model. To revise the profile, increment its version and update the checksum
if replacing the reference. Existing jobs retain their original profile snapshot.

Example:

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
`host:gpu-b60` with image and speech tools, including while an external video job
is pending. Completion attaches an owned playable MP4 to the originating chat;
web chat uses native video controls, and the Android source provides a Play video
action. Android changes require an updated APK.

The tool job ID is also the backend idempotency key. An interrupted Clara server
reconnects to that backend job without rereading a changed profile or resubmitting
inference. Backend restarts mark unfinished work unknown and stop identified
orphan workers; uncertain jobs are never regenerated automatically.

The lightweight [video service](../scripts/clara-video-service.py) listens only
on `127.0.0.1:8896`; `VIDEOGEN_BASE_URL` overrides the client address. It starts the
existing private ComfyUI worker on port 8196 for one job, acquires the existing
PCI/shared image-TTS locks through its launcher, verifies Intel XPU placement,
and stops the worker before publishing terminal status. An occupied ComfyUI port
or GPU rejects execution without attaching to another worker.

Install [clara-video.service](../systemd/clara-video.service) in Clara's user
systemd directory and enable it. It uses the existing `clara` toolbox and
`~/minimax-h3-b60/comfy-xpu` runtime. That previously qualified runtime, its
`run-in-container.sh`, private GGUF loader, model symlinks and verified FFmpeg
under `~/minimax-h3-b60/runtime/export/bin` are prerequisites; no weights are
downloaded or converted by the tools. The original Vulkan runtime is preserved.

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
Sohee TTS voice. The audio VAE must be available in the private runtime's
`models/vae` directory; missing weights or audio output fail the job rather than
silently dropping requested audio.

Set `include_audio=false` to skip audio VAE loading, decoding and export and
produce a silent MP4. The transformer still samples joint audio latents internally.
No reference audio is supplied or encoded in either mode. Each report records
the requested audio mode and verifies the corresponding presence or absence of
the MP4 audio track. Generation
stops after twenty minutes or below 1 GiB available host RAM. Cancellation stops
only the worker belonging to this job; the GPU reservation remains until shutdown.
