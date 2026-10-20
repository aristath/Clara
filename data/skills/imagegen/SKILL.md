---
name: imagegen
description: Generate images and semantic edits with recipe-selected Krea or Qwen on Clara's RTX 3090. Shared appearance comes from the visual-identity playbook.
---

Use `run_playbook` with `generate-clara-image` to draw Clara. Supply `inputs.prompt`
with the scene. The playbook gets her exact appearance from `visual-identity`;
it no longer selects identity or home seed images. `entities: []` generates a
scene without inserting an identity. Other subjects require descriptions in
the visual-identity recipe. Animations still use their existing reference flow.

Clara can edit `visual-identity/recipe.json` through the playbook file tools to
evolve her appearance. Edit `generate-clara-image/recipe.json` for the default
model, optional style and sampling settings; edit `styles.json` for style mapping
and triggers. User overrides are used without changing Core or restarting it.

Discover the Images capability to use `generate_image`, `edit_image`, `view_image`
and `attach_image`. Direct generation requires a prompt. Editing requires an
instruction and an explicit image. Optional `identities` is an array of the text
identity objects returned by `visual-identity`. Omit it for general images.

`model` is optional: `krea` (Wild Turbo), `krea-lusty`, or `qwen-image-2.1`.
Omission uses the recipe. Krea accepts one explicit `reference_image` or local
reference path and automatically loads ReID. Qwen supports ten ordered references.
A reference is not the numeric random seed. Krea supports the catalog's style
LoRAs, with separate style and ReID strengths. Selecting a style appends its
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
