# Image generation, editing, and attachments

Clara's image tools use router-managed CUDA on the RTX 3090. The editable
`generate-clara-image/recipe.json` supplies the default model and per-model
sampling settings. Explicit tool arguments override it. The available checkpoints are Moody Krea2 v3 FP8 (`krea`, the default), original
Krea-2 Turbo FP8 (`krea-2-turbo-original-fp8`), Lusty Q8 (`krea-lusty`), and Wild
Turbo Q8 (`krea-wild`). Every checkpoint uses the Quiho abliterated FP8 text
encoder and original Krea VAE. Qwen-Image-2.1 is not a tool option.

## Tools and assets

- `generate_image` requires `prompt` and uses text inputs only.
- `edit_image` requires `instruction` and one source image through `input_path`.
- `view_image` loads existing image pixels for Clara to inspect. Supply exactly
  one local `path` or owned `asset_id`. It does not invoke the image generator.
- `attach_image` attaches an existing local image or base64 data URL without
  generating. Imported images can reuse an owned byte-identical asset; generation
  and editing create new owned assets.

Generation/editing save and attach one PNG automatically and send it to the phone
display in conscious and subconscious runs. No separate display tool call is needed.
If the phone is unavailable, the saved image still succeeds and the result reports
the display failure separately. Do not attach or generate the same result again.

## Failures and cancellation

Background tool jobs use `tool_job_status`, `tool_job_wait` and
`tool_job_cancel`. An accepted or uncertain job must not be resubmitted to poll it.

## Using the tools as Clara

Use `generate_image` with the scene in `prompt`. The tool calls the editable
`generate-clara-image` playbook, which resolves the configured text identities
through `visual-identity`, prepares the request and submits a private render job.
Omitted `entities` uses the recipe's subjects (initially Clara); `[]` inserts no
identity. Describe the scene, pose, clothing, lighting and framing. Appearance
details are needed only for a deliberate change.

`edit_image` enters the same playbook with one source and an instruction. The
source establishes appearance; editing adds no automatic text identity.

`visual-identity/recipe.json` contains the shared descriptions. The exact text
and its recipe hash are saved without LLM rewriting. The video playbook uses
the same identities and image workflow for a generated WAN starting frame.

The image folder owns `tools.json` (public tool schemas and instructions),
`recipe.json` (model filenames and defaults), `adapters.json` (content adapter mappings and strengths), `styles.json` (style mappings), and
`playbook.js`/`files.mjs` (preparation). Effective user overrides are read for new
calls. Core owns source bytes, backend transport, durable jobs, saved assets and
delivery. The private render operation is unavailable as a public model tool.

## Generation options

Both tools accept `explicit` (boolean, default false), `model`, `style`, `style_strength`, `width`, `height`, `steps`, `guidance`, `seed`,
`negative_prompt`, `sampler`, `scheduler`, `adapters`, `filename`
and `alt`. Unknown model/style combinations fail before backend submission.

Model and sampling defaults are read at request execution from the effective
`generate-clara-image/recipe.json`, including user overrides. Initial defaults:
1344×768, Euler/simple, random numeric seed; Krea uses 8 steps/CFG 1,
Wild and original Turbo also use 8/1; Lusty uses 52/3.5. Editing derives dimensions from its source image, downscaled to a maximum 1024-pixel edge and rounded to multiples of 32,
unless dimensions are explicit. Dimensions support multiples of 32 from 64–4096,
subject to advertised runtime limits and available memory.

The numeric `seed` controls randomness.
`-1` requests a new seed. The actual backend seed is saved with the result.
`negative_prompt` defaults to empty text. No safety classifier, automatic safety
negative prompt, or content filtering is added by this pipeline.

## Selectable Krea adapter stack

In the media library, open **Create media → Generation options** to enable or
disable each of the three content adapters. The model selector offers all four
Krea checkpoints. These controls submit the same choices as the image tools.

`adapters` is an exact ordered list of content-adapter IDs. Omit it to use
`recipe.json`'s `default_adapters`: `realism-engine` followed by
`penetration-control`. Use `[]` to disable all content adapters, or select any
combination of `realism-engine`, `penetration-control`, and `backshots`.
`adapters.json` maps these to Realism Engine Krea2 v3.1 at 0.7, Penetration Control
Krea2 v4 at 1.0, and Backshots/Doggystyle Krea2 v1 at 1.0. Editing inserts ReID
following these adapters; the selected style is independent and loads last.

For example, `model: "krea-2-turbo-original-fp8", adapters: ["realism-engine"]`
selects the original Turbo checkpoint with Realism Engine alone. Add
`style: "none"` to disable styling too. The adapter list, filenames and strengths
are frozen in saved generation metadata and reused on regeneration. Changes to
today's adapter defaults do not change a saved new image's stack.

Selection is independent of `explicit`, `nsfw`, prompt text and style. The
editable recipe retains `explicit: false`. The flag is recorded, while `nsfw`
controls sensitive-media classification independently. No content filtering or
automatic prompt rewriting is added.

Every Krea checkpoint uses `krea2_quiho_abliterated_fp8.safetensors` and the
original `krea2.safetensors` VAE, including Lusty. Original Turbo uses the pinned
[Comfy-Org FP8 weights](https://huggingface.co/Comfy-Org/Krea-2/blob/1171f4dc7e325bf3734586942e737872506c73e1/diffusion_models/krea2_turbo_fp8_scaled.safetensors).

## Styles and editing

The editable `generate-clara-image/styles.json` maps each Krea style ID to its
LoRA, trigger, display name and default strength. The initial Krea default is
`softwatercolor` (Soft Watercolor · Art Deco) at strength 1, with the trigger
`Art Deco watercolor style`. Other styles remain selectable. Available initial IDs are darkbrush, dotmatrix,
kidsdrawing, neondrip, rainywindow, retroanime, softwatercolor, sunsetblur and
vintagetarot. Style selection loads the LoRA and appends its trigger at the end
of the identity-plus-scene prompt. `style: "none"` disables styling; strength zero
disables both adapter and trigger.

`edit_image` takes one source through `input_path`: an owned image asset ID or a
local path, including `@/` and `~/`. The source must be PNG/JPEG/WebP, at most
32 MiB. Krea editing activates ReID with vision and VAE conditioning; its optional
`reid_strength` controls likeness preservation independently of style strength.
Generation does not load ReID. Native transparent output is not supported by Krea. Generative editing is not
pixel-exact. Masks, regional
inpainting and an img2img `strength` control are not exposed. For exact cropping,
resizing or pixel operations use an image-processing program and `attach_image`.

## Backend configuration

`services.imageBaseUrl` in [runtime settings](../data/runtime.json) selects the gateway at `http://127.0.0.1:1234`; the private
job service listens on 1235. The client queries per-model capabilities and checks
model and RTX 3090 CUDA runtime identity before submitting once. Model defaults
belong to the playbook recipe, not an environment variable. `media.imageTimeoutMs` in runtime settings
defaults to 30 minutes including queue time, with a one-hour maximum.

The gateway and job service hold no GPU model. The inference-router drains GPU
inference, runs one disposable worker, cleans it up and restores the LLM before
returning. See [single GPU media handoffs](single-gpu-media.md).

## Qualified runtime and persistence

Krea uses `~/clara-media-cuda/krea` with models and pinned nodes linked from the
verified `~/models/krea2` bundle. Run
[configure-krea-image.py](../scripts/configure-krea-image.py) to verify all weights
and provision those links; it neither starts models nor restarts services.
Krea workers pin the RTX 3090 UUID from their runtime manifest. Video dispatch
and its models remain unchanged.

The shared image service retains job settings, source-image hashes, workflow,
ComfyUI history and CUDA device report under `image/jobs/<id>`. Outputs live
under the selected runtime. Restarts fail interrupted jobs without replaying
them. Assets retain the assembled prompt, frozen identities, recipe snapshot/hash,
actual model, adapters, strengths, effective seed/settings and backend job ID.

Source: [tools](../src/lib/server/tools/images.ts),
[client](../src/lib/server/integrations/imagegen.ts),
[recipe reader](../src/lib/server/integrations/image-recipes.ts),
[image service](../scripts/clara-image-service.py), and
[Krea workflow](../scripts/clara_krea.py).

Use `nsfw: true` to classify intimate or sexually explicit output in the media library. This is separate from generation settings. Omit to inherit a marked saved source, or use false to override it. See [NSFW classification](media-library.md#nsfw-classification).
