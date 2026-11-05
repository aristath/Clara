# Video generation

Video tool results reach Clara's vision through native video input, including
when retained in chat history. `view_video` loads a saved video or GIF by asset ID.
The model's video processor handles temporal frames; no still extraction is required.

Completed videos and animations are automatically sent to the phone display from
conscious and subconscious runs, after the video and preview are saved. Only the
video is selected. Display delivery failure is reported separately and does not
invalidate the saved video or cause generation to repeat.

Clara runs WAN Remix and MiniMax H3 on the RTX 3090 through the inference-router.
The router unloads the resident LLM, starts one disposable CUDA worker, cleans it
up and restores the LLM. Both models keep durable backend job IDs, cancellation,
owned video attachments and reproducible settings.

## Playbook and defaults

Call `generate_video` with `prompt`. The tool runs `generate-clara-video`; its
editable `tools.json` supplies the schema and instructions. The playbook runs
`files.mjs` to prepare the request, then submits a private durable render job.
Its editable [recipe](../data/playbooks/generate-clara-video/recipe.json) defines
the default model, subjects and settings for each model. Optional arguments
override these defaults. The initial default is `wan-remix`: 576×320, 49 frames,
16 fps, eight steps, CFG 1, Euler/simple, shifts 8 and tiled decoding. A 49-frame
clip at 16 fps lasts 3.0625 seconds. `model: "minimax-h3"` selects the existing
Q4_K_M MiniMax model, initially 576×320, four seconds, five steps and audio.

Subjects come from the same editable `visual-identity/recipe.json` text used by
image generation. Text identity is injected into text-only video, or into image
generation when the playbook creates a starting frame. Video with a starting
frame or image/video references omits automatic appearance text. For WAN, the
starting image's saved, enabled styles contribute their exact trigger lines at the
end of the scene/action prompt (for example `Art Deco watercolor style` or
`Purple retro anime style`). Existing copies of that line are not duplicated.
This uses the image's saved style definitions, including combinations, independently of today's image defaults or catalog;
unstyled images, strength-zero styles and sources without saved generation-style
metadata add no line. Both asset IDs and saved asset paths are supported. The
chosen source styles are recorded in video provenance as `start_frame_styles`.
Omitted `entities` inherits the video recipe's subjects;
`entities: []` inserts no identity. Additional subjects must first be configured
in `visual-identity`. No identity/home images, fixed anime style, safety negatives
or rewritten scene prompts are added.

The tool instructions tell Clara that the pipeline supplies her configured
appearance. With an existing starting frame, the image establishes the appearance
and starting scene; the prompt describes what happens next and how the camera
moves. Ordinary breathing and incidental motion stay implicit unless she wants
to emphasize them. For example: “She sleeps peacefully. The camera remains still.”

## WAN frame conditioning and controls

`start_frame` is an owned PNG/JPEG/WebP asset ID or local path (`@/`, `~/` and
absolute paths work). Optional `end_frame` enables native first/last-frame
conditioning. Without a starting frame, the playbook calls `generate-clara-image`
to create one; `start_frame_prompt` can describe a separate opening composition.
`start_frame_options` is an object of image-playbook inputs, such as model,
ordered `adapters` selections with strengths, width, height and seed. Starting-frame generation and video
generation are separately checkpointed, so recovery does not repeat accepted work.

All controls are available through the tool and playbook:

- Output: `width`, `height`, `frames`, `fps`, `duration_seconds`, `seed`.
  WAN dimensions are multiples of 16 (MiniMax: 32). WAN frames follow its native 4k+1 grid:
  1, 5, 9, …, 16381. Explicit frames wins; an explicit duration replaces the
  recipe frame count and rounds to the nearest native count at the chosen fps.
  FPS controls playback duration, not how many frames the network generates.
  Seed `-1` requests fresh randomness; the effective seed is saved.
- Sampling: `steps`, `switch_step`, `guidance`, `sampler`, `scheduler` and
  `negative_prompt`. WAN needs at least two steps. The switch defaults to
  `floor(steps/2)` and must lie between 1 and steps−1.
- Expert overrides: `guidance_high`, `guidance_low`, `sampler_high`, `sampler_low`,
  `scheduler_high`, `scheduler_low`, `shift_high`, `shift_low`. Common guidance,
  sampler and scheduler apply to both experts unless overridden. Sampler and
  scheduler names are checked against the selected installed runtime.
- Decoding: `tiled_vae`, `tile_size`, `tile_overlap`, `temporal_size`,
  `temporal_overlap`. Overlap must be smaller than the corresponding tile.
  Defaults are 256/64 spatial and 32/8 temporal. Disable tiling for ordinary
  VAE decoding, at greater memory cost.

WAN is silent; `include_audio: true` is rejected. MiniMax reference-media fields
are also rejected for WAN rather than silently reinterpreted as endpoints.
Larger sizes/frame counts can exceed GPU or host memory; exposing native controls
does not guarantee every combination fits a 24 GB card.

```json
{
  "prompt": "Clara slowly raises her hand, steady camera",
  "start_frame": "OWNED_START_IMAGE_ID",
  "end_frame": "OWNED_END_IMAGE_ID",
  "frames": 49,
  "steps": 8,
  "switch_step": 4
}
```

## MiniMax references and audio

`model: "minimax-h3"` retains the existing Ref2VA checkpoint, Q4_K_M transformer
and Qwen3-VL encoder. It uses fixed 24 fps and accepts `duration_seconds` from
1–15 in whole native frames, `width`, `height`, `steps`, `guidance`, `seed`,
`negative_prompt`, `sampler`, `scheduler` and `include_audio`.

Ordered `reference_images` supports nine images, `reference_videos` three clips,
`reference_audios` three clips, and all types together twelve files. These are appearance, motion
and sound references; this checkpoint does not anchor endpoints. `start_frame`,
`end_frame` and WAN-specific settings are rejected for MiniMax.

Each video/audio reference must be 2–15 seconds, and each media group has a
15-second total. Video supports MP4/WebM/MOV/MKV; audio supports
WAV/MP3/FLAC/OGG/M4A. Inputs are snapshotted and normalized to native reference
formats. `reference_image_size` selects `match` or `max`.
`include_reference_video_audio` controls soundtrack conditioning independently
of generated output audio. References are numbered `<Picture n>`, `<Video n>`
and `<Audio n>`. No identity reference is inserted automatically.

MiniMax audio is generated jointly with video; it does not clone Clara's TTS
voice. `include_audio: false` skips output audio decoding/export, while audio
references can still condition the model. Requested audio must exist or the job
fails. Lossless generated audio is muxed into the MP4 as AAC and aligned to its
exact duration.

## Runtime and provenance

`generate_video` is the single public generation tool. Its playbook owns subject
selection, automatic starting images, prompt composition, recipe defaults and
sampling controls. Omit `entities` to use the configured default subjects; use
`entities: []` for a scene without saved identity text. Core resolves owned media,
submits the frozen request, observes the backend job and saves its output. Use
job status/wait/cancel to follow accepted work; never submit a duplicate to poll.

The service listens on loopback port 8896 and advertises capability API version 3,
both model identities, endpoint support and installed sampling choices. Core
checks the selected model, encoder, CUDA backend and provisioned runtime before
submitting. `VIDEOGEN_BASE_URL` overrides its address.

[configure-wan-video.py](../scripts/configure-wan-video.py) verifies the four exact
studio weights in `~/models/wan-remix` and provisions `~/clara-media-cuda/wan`.
It reuses the packaged UMT5 tokenizer/encoder, native WAN ComfyUI nodes and
ComfyUI-ClipProj's model unloading between text encoding, high/low experts and
VAE decoding. The worker uses the verified RTX GPU UUID. MiniMax retains its
existing `~/minimax-h3-b60/comfy-xpu` runtime; the historical path does not select
an Intel GPU. Both use the existing verified FFmpeg exporter.

Receipts remain in the service root's `video-jobs/<id>`. Artifacts are under the
selected runtime's `output/tool-<id>`: exact input frames/references, effective
prompt, identity/default recipe hashes, settings, workflow, history, MP4, preview
and report. Reference bytes are excluded from settings metadata. MP4 streams,
dimensions, duration, frame count and complete decoding are checked before
success. See [single GPU handoffs](single-gpu-media.md) for router ownership and
provisioning. The resource key `host:gpu-b60` serializes GPU media work;
placement is CUDA on the RTX 3090.

Use `nsfw: true` to classify intimate or sexually explicit output in the media library. This is separate from generation settings. Omit to inherit a marked saved source, or use false to override it. See [NSFW classification](media-library.md#nsfw-classification).

## Saved-video processing

`media_extract_frames` saves first, middle or last reference frames as PNG assets.
`media_stitch_videos` joins clips in order, normalizing dimensions and frame rate
to the first clip. Audio is normalized when requested and available; silent
segments receive matching silence. These CPU-only operations use the Go media
package and shared process runtime. Stable derivative IDs allow reuse, while
provenance and source classification follow the resulting assets. Cancellation
cleans up owned codecs and temporary files without deleting source media.
