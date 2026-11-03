---
name: imagegen
description: Generate images and semantic edits with recipe-selected Krea or Qwen on Clara's RTX 3090. Shared appearance comes from the visual-identity playbook.
---

Use `generate_image` with a `prompt` describing the scene, pose, clothing,
lighting and framing. It runs the editable `generate-clara-image` playbook,
which supplies Clara's exact appearance from `visual-identity`. Omitted `entities`
uses the recipe's subjects; `entities: []` inserts no identity. Other subject
names must exist in the visual-identity recipe. Describe appearance only for a
deliberate change.

Use `edit_image` with an `instruction` and one required `input_path` (owned asset
ID or local path). The source establishes appearance; editing adds no automatic
text identity. Successful generation and editing save, attach and display one
image. `view_image` inspects existing pixels; `attach_image` attaches an existing
file without generating.

Edit `generate-clara-image/tools.json` for tool schemas and instructions,
`recipe.json` for model filenames and defaults, `styles.json` for style mapping,
and `playbook.js`/`files.mjs` for image preparation. Core handles durable backend
jobs, source bytes, storage and delivery. User overrides take effect without
restarting Core. Edit `visual-identity/recipe.json` to evolve saved appearances.

`model` is optional: `krea` (Quiho Moody Krea2 Mix v3), `krea-lusty`, or `qwen-image-2.1`.
Omission uses the recipe. Generation uses text inputs only. Editing uses one
source image; Krea automatically loads ReID and exposes `reid_strength` to control
likeness preservation. Krea supports the catalog's style LoRAs with a separate
style strength. Selecting a style appends its
trigger; `style: "none"` disables it. Qwen does not accept Krea styles.

Sampling defaults come from the selected model's recipe entry. Width, height,
steps, guidance, seed, sampler, scheduler and negative_prompt can be overridden.
Native transparency requires Qwen. There is no mask or img2img strength control.
Generative edits do not guarantee pixel preservation; use an image-processing
program for exact cropping/resizing/compositing, then attach the result.

Images execute as durable background jobs. Wait for their existing receipt with
`tool_job_status`/`tool_job_wait`; cancel with `tool_job_cancel`. Do not resubmit an
accepted or uncertain request. Successful tools save and attach their image;
do not call `attach_image` again. `view_image` loads pixels for inspection.
Prompts contain only the supplied identity, scene, explicit format request (Qwen)
and selected style trigger; no automatic content filters or safety prompts.
