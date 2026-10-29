# Image and video generation playbooks

`generate-clara-image` and `generate-clara-video` accept an original `prompt`,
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
and recipe hash used. There is no automatic identity/home image selection and no
fixed anime style. The old seed-image `count` input is retired for both pipelines.

## Images

The editable `generate-clara-image/recipe.json` defines the default model, model
sampling defaults, default style and adapter strengths. Initially Krea is the
default, with both anatomy adapters always enabled and `softwatercolor`
(Art Deco watercolor) as its default style at strength 1. The `explicit` flag
remains available independently of adapter loading; sensitive-media hiding still
uses `nsfw`. `model` can choose `krea`, `krea-lusty` or `qwen-image-2.1`.
`style` chooses an adapter from `styles.json`; its trigger phrase is appended
without rewriting the scene. `style: "none"` disables styling. Krea loads ReID
when an explicit reference is supplied; references are optional for generation.

Use `reference_image` as an owned asset ID or local path, or ordered
`reference_paths` for explicit references. Width, height, steps, guidance, seed,
sampler/scheduler, negative prompt, style_strength and reid_strength can override
the recipe. Seed `-1` means random. See [image generation](images.md).

```json
{
  "playbook_id": "generate-clara-image",
  "inputs": {
    "prompt": "Clara reading beside a sunlit window",
    "style": "retroanime"
  }
}
```

## Videos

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

`<image>`, `<edit-image>` and `<video>` pass only explicit overrides, so omitted
values continue to follow editable playbook defaults.

Existing installations with user playbook copies also need their saved image
recipe's `default_style` set to `softwatercolor` and the video playbook's identity
selection/composition updated. Preserve other saved settings (including output
sizes, identity text, prompt guidance and sensitive-media flags). Changes to core
files alone do not replace those user overrides. The image service and Clara
application code must also be released for unconditional adapters and the raw
animation-tool guard to take effect.

## Explicit reference selectors

The independent `identity-seeds` and `generation-references` playbooks remain
available to callers that deliberately want media-library references. They are
not called automatically by the image/video pipelines.

`identity-seeds` searches the caller's owned `identity-seed` image catalog for a
specified `person` (default Clara), then uses the subconscious model to select `count` distinct
images (default two, range 1–10). `kind` supports human or dog selection criteria;
`purpose: "home-setting"` instead selects one home image or none according to the
scene. Its output is a plain JSON array of validated image metadata, with the
caller’s ordering preserved. It never borrows another user’s assets.

`generation-references` resolves explicit reference entities configured in
[data/reference-entities.json](../data/reference-entities.json) and caller-owned
overrides, plans image slots, optionally selects a home reference, and returns
ordered reference IDs and prompt roles. These explicit reference contracts are
separate from `visual-identity` text recipes.

## Delivery and recovery

Run these playbooks through `run_playbook`, which waits for the final result. Use
`read_playbook_run` to inspect an existing run. Successful generation returns one saved media attachment
and its metadata. Accepted backend jobs are observed by stable ID, never
regenerated to poll. Cancellation stops the worker owned by that job. Each run
uses its own folder under `@/playbooks/artifacts/<playbook-id>/<run-id>`; successful
runs clean their working folders after checkpointing the result. Failed runs
retain execution evidence for inspection.
