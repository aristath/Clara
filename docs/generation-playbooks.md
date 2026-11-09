# Image and video generation playbooks

`generate_image` runs `generate-clara-image`; `generate_video` runs
`generate-clara-video`. Both workflows accept an original `prompt` and
optional model controls. Describe the scene and any appearance details in the prompt.
User playbook overrides take precedence over bundled files.

## Images

The editable `generate-clara-image/recipe.json` selects models and pipeline
entrypoints. Krea2 definitions, controls and backend scripts live inside that
playbook; Go owns request preparation and selected-definition snapshots.
The generic orchestration freezes the selected files
and settings for recovery and regeneration. Core executes the pipeline script,
stores its returned image, and handles attachments and delivery. Tools and the
media library derive choices from the same playbook definitions. See
[image generation](images.md) for searchable adapter/style catalogs, ordered combinations, controls, and pipeline replacement.

## Videos

The video folder's `tools.json` supplies the public schema and instructions.
`playbook.js` calls the native Go helper for defaults, prompt
preparation and timing; Core handles the private durable render job, media
access, backend transport and saved-video delivery.

The editable `generate-clara-video/recipe.json` defines `default_model`
and separate defaults for `wan-remix` and `minimax-h3`. WAN accepts `start_frame`
and optional `end_frame` as owned images or local paths. Without a starting
frame, the playbook calls `generate-clara-image`; `start_frame_prompt` and an
object of `start_frame_options` customize the opening image. Image and video
steps have separate durable checkpoints. WAN receives the scene/action prompt followed by the starting image's saved style
trigger when enabled. The saved trigger is reused even if the current image style
default or catalogue has changed; no trigger is added for an unstyled or
strength-zero source.

WAN exposes frame count/playback rate, resolution, seed, negative prompt,
steps/switch boundary, common and per-expert CFG/samplers/schedulers/shifts,
and tiled VAE decoding controls. MiniMax retains generated audio, fixed 24 fps
and ordered image/video/audio reference controls. Its Ref2VA checkpoint does not
anchor endpoints. See [video generation](videos.md) for every option and examples.

Image and video tools pass only explicit overrides, so omitted
values continue to follow editable playbook defaults.

User playbook files override bundled files. Edit the effective files when changing
defaults or workflows, preserving unrelated customizations.

## Explicit reference selectors

The `identity-seeds` playbook selects owned library images.
`generation-references` plans visual references for image or video generation.
Call these explicitly when needed.

`identity-seeds` searches the caller's owned `identity-seed` image catalog for a
specified `person` (default Clara), then uses the subconscious model to select `count` distinct
images (default two, range 1–10). `kind` supports human or dog selection criteria;
`purpose: "home-setting"` instead selects one home image or none according to the
scene. Its output is a plain JSON array of validated image metadata, with the
caller’s ordering preserved. It never borrows another user’s assets.

`generation-references` resolves explicit reference entities configured in
[data/reference-entities.json](../data/reference-entities.json) and caller-owned
overrides, plans up to nine image slots for a video or ten for an explicit
`medium: "image"`, optionally selects a home reference, and returns
ordered reference IDs and prompt roles. These references are selected explicitly.
Omitting `medium` retains the existing video contract. Image roles use `<image1>`
labels; video roles use `<Picture 1>`. The native helpers keep selection prompts,
registries, styles, recipes and catalogs in their existing editable files.

## Delivery and recovery

Image and video tools wait for their workflow result. Run other playbooks through
`run_playbook`. Use
`read_playbook_run` to inspect an existing run. Successful generation returns one saved media attachment
and its metadata. Accepted backend jobs are observed by stable ID, never
regenerated to poll. Cancellation stops the worker owned by that job. Each run
uses its own folder under `@/playbooks/artifacts/<playbook-id>/<run-id>`; successful
runs clean their working folders after checkpointing the result. Failed runs
retain execution evidence for inspection.

A video submission keeps its exact request and source bytes until acceptance is
confirmed. Recovery observes the same backend ID and can resend an unacknowledged
request unchanged when no backend job exists. Confirmed accepted jobs are never
regenerated. Acceptance discards the local frozen bytes; the backend owns its
saved inputs. Terminal backend receipts are saved before media publication, so
storage recovery can finish saving without holding the GPU or repeating rendering.
