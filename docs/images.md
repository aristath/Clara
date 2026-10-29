# Image generation, editing, and attachments

Clara's image tools use router-managed CUDA on the RTX 3090. The editable
`generate-clara-image/recipe.json` supplies the default model and per-model
sampling settings. Explicit tool arguments override it. Initial models are
Quiho Moody Krea2 Mix v3 FP8 (`krea`, the default), with its abliterated FP8 encoder, Lusty Krea-2 Q8 (`krea-lusty`) and the
existing Qwen-Image-2.1 UC INT8 ConvRot (`qwen-image-2.1`).

## Tools and assets

- `generate_image` requires `prompt`; images are optional explicit references.
- `edit_image` requires `instruction` and at least one image through `input_path`,
  `reference_image` or `reference_paths`. The base `input_path` comes first.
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

Use `run_playbook` with `generate-clara-image` for images of Clara or other
configured text identities. Its `entities` defaults to the recipe's subjects;
`[]` disables identity insertion. It calls `visual-identity` for each subject,
then the image tool. No identity or home images are selected automatically.
The video playbook uses the same text identity and can generate a Krea starting frame for WAN.

The `<image>` guide tells Clara that the pipeline supplies her configured
appearance. Her prompt describes the scene, pose, clothing, lighting and framing;
appearance details are needed only for a deliberate change.

`visual-identity/recipe.json` contains the shared appearance descriptions. Clara
can edit this through the existing playbook file tools; no separate profile file
or Core modification is needed. The exact text and its recipe hash are returned
without LLM rewriting. Other pipelines can request the same identity later.

Direct image tools accept optional `identities` returned by that playbook, as an
array of `{subject, description, recipe_sha256?}`. Omit this for general images.
Descriptions are prepended verbatim to the scene/instructions.

## Generation options

Both tools accept `explicit` (boolean, default false), `model`, `style`, `style_strength`, `reid_strength`, `identities`,
`reference_image`, `reference_paths`, `width`, `height`, `steps`, `guidance`, `seed`,
`negative_prompt`, `sampler`, `scheduler`, `transparent_background`, `filename`
and `alt`. Unknown model/style combinations fail before backend submission.

Model and sampling defaults are read at request execution from the effective
`generate-clara-image/recipe.json`, including user overrides. Initial defaults:
1024×1024, Euler/simple, random numeric seed; Krea Turbo uses 8 steps/CFG 1,
Lusty uses 52/3.5, and Qwen uses 25/1. Editing derives dimensions from the first
reference, downscaled to a maximum 1024-pixel edge and rounded to multiples of 32,
unless dimensions are explicit. Dimensions support multiples of 32 from 64–4096,
subject to advertised runtime limits and available memory.

The numeric `seed` controls randomness; it is distinct from a reference image.
`-1` requests a new seed. The actual backend seed is saved with the result.
`negative_prompt` defaults to empty text. No safety classifier, automatic safety
negative prompt, or content filtering is added by this pipeline.

## Standard Krea anatomy adapters

Both anatomy adapters load for every Krea generation and edit, including the
starting images created by the video playbook. Loading is independent of the
prompt, selected style and `explicit` flag. The editable recipe still starts
with `explicit: false`; both generation and editing retain that flag and record
its resolved value. Qwen retains its existing rejection of `explicit: true`.
The two adapters are `krea2_romix_anatomy_both.safetensors` at 1.0 and
`krea2_romix_anatomy.safetensors` at 0.3. Their filenames and strengths are fixed
in the Krea workflow; there is no arbitrary LoRA request parameter.

The `explicit` flag does not filter, rewrite or classify prompts. Sensitive-media
classification and concealment continue to use `nsfw`, independently of adapter
loading. Ordinary images do not become sensitive merely because the standard
adapter chain is enabled. The backend workflow records the actual adapter chain.

The default Krea checkpoint is `krea2_moody_v3_fp8.safetensors` and its encoder
is `krea2_quiho_abliterated_fp8.safetensors`. The Quiho VAE is byte-identical
to the existing `krea2.safetensors`, so that verified file is reused. Lusty
keeps its original encoder.

## Styles and references

The editable `generate-clara-image/styles.json` maps each Krea style ID to its
LoRA, trigger, display name and default strength. The initial Krea default is
`softwatercolor` (Soft Watercolor · Art Deco) at strength 1, with the trigger
`Art Deco watercolor style`. Other styles remain selectable. Qwen does not
inherit the Krea style default. Available initial IDs are darkbrush, dotmatrix,
kidsdrawing, neondrip, rainywindow, retroanime, softwatercolor, sunsetblur and
vintagetarot. Style selection loads the LoRA and appends its trigger at the end
of the identity-plus-scene prompt. `style: "none"` disables styling; strength zero
disables both adapter and trigger. Qwen does not accept Krea styles.

Krea accepts one explicit image and automatically activates ReID with vision and
VAE reference conditioning. Anatomy adapters always load first, then ReID, then the
selected style adapter, with separate strengths. No reference means no ReID and ordinary text-to-image generation.
Qwen retains up to ten ordered references, addressed as `<image1>`, `<image2>`,
etc. Do not apply Qwen's numbered-reference instructions to the Krea workflow.

`reference_image` accepts an owned image asset ID or local absolute path.
`reference_paths` and `input_path` take local paths, including `@/` and `~/`.
PNG/JPEG/WebP images must each be at most 32 MiB. All reference inputs count toward
the selected model's limit. Native transparent output is supported by Qwen only.
Reference editing regenerates the image and is not pixel-exact. Masks, regional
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

Qwen continues using `~/clara-media-cuda/image` and its existing weights/nodes.
Krea uses `~/clara-media-cuda/krea` with models and pinned nodes linked from the
verified `~/models/krea2` bundle. Run
[configure-krea-image.py](../scripts/configure-krea-image.py) to verify all weights
and provision those links; it neither starts models nor restarts services.
Krea workers pin the RTX 3090 UUID from their runtime manifest. Video dispatch
and its models remain unchanged.

The shared image service retains job settings, reference hashes, workflow,
ComfyUI history and CUDA device report under `image/jobs/<id>`. Outputs live
under the selected runtime. Restarts fail interrupted jobs without replaying
them. Assets retain the assembled prompt, frozen identities, recipe snapshot/hash,
actual model, adapters, strengths, effective seed/settings and backend job ID.

Source: [tools](../src/lib/server/tools/images.ts),
[client](../src/lib/server/integrations/imagegen.ts),
[recipe reader](../src/lib/server/integrations/image-recipes.ts),
[image service](../scripts/clara-image-service.py), and
[Krea workflow](../scripts/clara_krea.py).

Use `nsfw: true` (or inline `nsfw="true"`) to classify intimate or sexually explicit output in the media library. This is separate from generation settings. Omit to inherit a marked saved source, or use false to override it. See [NSFW classification](media-library.md#nsfw-classification).
