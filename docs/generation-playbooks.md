# Image and video generation playbooks

`generate_image` runs `generate-clara-image`; `generate_video` runs
`generate-clara-video`. Both workflows accept an original `prompt`,
optional model controls and `entities`. They use the same editable text identity.
Call `list_playbooks` to inspect the effective installed definitions; user
playbook overrides take precedence over bundled files.

## Shared text visual identity

`visual-identity` returns `{subject, description, recipe_sha256}` for `subject`
(default Clara). It reads the exact description from its editable `recipe.json`,
without selecting images or asking an LLM to rewrite it. Both generation
playbooks call this provider when text identity is needed. Video with visual
references does not automatically add identity text to its prompt. Edit the recipe through the playbook file editor;
add subjects and aliases there before using their names in `entities`.

Each generation recipe defines `default_subjects`. Omitted `entities` inherits
that list; explicit `[]` adds no identity text. When text identity is needed,
unknown subjects fail rather than
borrowing Clara's identity. Images and videos save the actual identity description
and recipe hash used.

## Images

The editable `generate-clara-image/recipe.json` defines the default model, model
sampling defaults, default style and adapter strengths. Initially Krea is the
default, with Realism Engine 0.7 followed by Penetration Control v4 at 1.0 always enabled and `softwatercolor`
(Art Deco watercolor) as its default style at strength 1. The `explicit` flag
is independent of adapter loading; sensitive-media hiding still
uses `nsfw`. `model` can choose `krea`, `krea-2-turbo-original-fp8`, `krea-lusty` or `krea-wild`.
`style` chooses an adapter from `styles.json`; its trigger phrase is appended
without rewriting the scene. `style: "none"` disables styling.

Generation uses text inputs only. To edit an image, use `edit_image` with one
required `input_path` and an instruction. Width, height, steps, guidance, seed,
sampler/scheduler, negative prompt and style_strength can override
the recipe. Seed `-1` means random. See [image generation](images.md).

Call `generate_image` with:

```json
{
  "prompt": "Clara reading beside a sunlit window",
  "style": "retroanime"
}
```

The image folder's `tools.json` supplies public schemas and instructions.
`playbook.js` and `files.mjs` resolve identities, styles, defaults and edit sizing;
Core handles the private durable render job and saved-image delivery.

## Videos

The video folder's `tools.json` supplies the public schema and instructions.
`playbook.js` runs the editable `files.mjs` script for defaults, identity, prompt
preparation and timing; Core handles the private durable render job, media
access, backend transport and saved-video delivery.

The editable `generate-clara-video/recipe.json` defines `default_model`, subjects
and separate defaults for `wan-remix` and `minimax-h3`. WAN accepts `start_frame`
and optional `end_frame` as owned images or local paths. Without a starting
frame, the playbook calls `generate-clara-image`; `start_frame_prompt` and an
object of `start_frame_options` customize the opening image. Image and video
steps have separate durable checkpoints. Text identity is applied to the generated
starting image only; WAN receives the scene/action prompt without the appearance
description, followed by the starting image's saved style trigger when enabled.
The saved trigger is reused even if the current image style default or catalogue
has changed; no trigger is added for an unstyled or strength-zero source.
Existing starting frames and MiniMax visual references also suppress
automatic text identity; text-only video retains it.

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
`generation-references` plans visual references for MiniMax video generation.
Call these explicitly when needed.

`identity-seeds` searches the caller's owned `identity-seed` image catalog for a
specified `person` (default Clara), then uses the subconscious model to select `count` distinct
images (default two, range 1–10). `kind` supports human or dog selection criteria;
`purpose: "home-setting"` instead selects one home image or none according to the
scene. Its output is a plain JSON array of validated image metadata, with the
caller’s ordering preserved. It never borrows another user’s assets.

`generation-references` resolves explicit reference entities configured in
[data/reference-entities.json](../data/reference-entities.json) and caller-owned
overrides, plans up to nine image slots for a video, optionally selects a home reference, and returns
ordered reference IDs and prompt roles. These explicit reference contracts are
separate from `visual-identity` text recipes.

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
