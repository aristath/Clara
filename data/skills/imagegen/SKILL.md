---
name: imagegen
description: Generate images or perform semantic image edits with Qwen-Image-2.1 and the Heretic encoder on the dedicated Intel B60. The image tools attach their results directly to chat.
---

# Skill: imagegen

Use `generate_image` for new images and `edit_image` for natural-language changes
to existing images. Discover the **Images** capability group (`core:images`) to
expose these tools. Both use the resident Qwen-Image-2.1 service on the Intel B60.
Do not invoke the retired SD3.5 CPU script or start another model process.

For generation, provide `prompt` with a concrete subject, composition, style,
lighting, and any exact text. For editing, provide the attached image's
`local_path` as `input_path` and a clear `instruction` describing the intended
change and what to preserve. Edits use reference-image conditioning; there is no
SD3.5 `strength` control. Describe subtle or broad changes in the instruction.

Defaults are 1024 squared, 25 Euler steps, guidance 3, and a random seed. Edits
derive their default dimensions from the source with a maximum edge of 1024.
Use a fixed `seed` for repeatable comparisons. Optional `width` and `height` must
be multiples of 32, 256–1536 per axis, with at most 1048576 pixels total.
Use fewer `steps` only for a requested draft or testing; quality drops at low counts.

The tools take several minutes, including any queue wait. Wait for completion.
They return an image attachment and asset ID; do not call `attach_image` again.
Do not automatically repeat a failed request: an error with a job ID may mean
generation is still running. Queued jobs can be cancelled; running jobs cannot
currently be interrupted. Report that limitation accurately if a user stops one.

For exact cropping, resizing, annotation, format conversion, or precise pixel
compositing, use a suitable image-processing program through `run_shell`, then
call `attach_image` with the output path. Generative editing does not guarantee
exact pixel operations. `attach_image` also remains available for other existing
image files. The tools add no prompt filtering or prompt rewriting.
