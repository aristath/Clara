---
name: OpenJourney
description: Generate new images or semantic image variants with the local OpenJourney Stable Diffusion backend
---

# Skill: openjourney

Use this skill when the user wants a new image, a style-driven variant, or a semantic transformation that should be generated rather than edited deterministically.

Do not use OpenJourney for precise pixel edits, crops, recolors, annotations, or simple cleanup. Use `edit_image` for those. OpenJourney is for creation and broad reimagining.

## Local Backend

The local backend lives at `~/assistant/scripts/openjourney.py` and runs on the Pi CPU through a dedicated Python virtualenv.

Use these commands:

```bash
~/assistant/.venv-openjourney/bin/python ~/assistant/scripts/openjourney.py txt2img --prompt "<prompt>"
```

```bash
~/assistant/.venv-openjourney/bin/python ~/assistant/scripts/openjourney.py img2img --prompt "<prompt>" --init-image "/path/to/image.png"
```

The script prints JSON with an `output_path`. After it finishes, call `attach_image` with that path so the generated image appears in chat.

## Prompting

For this model, include the style cue `mdjrny-v4 style` when it helps the result. Keep prompts concrete, visual, and specific.

Recommended defaults:
- `txt2img`: 512x512, 20-30 steps, guidance around 7.5
- `img2img`: use a source image path, 20-30 steps, guidance around 7.5, strength around 0.6-0.75

## When To Use It

Use OpenJourney when the user asks for:
- A new illustration, poster, scene, object, or concept art
- A semantic rewrite of an existing image where the content can change
- A stylized re-generation from an input image

Do not use it when the task is:
- A deterministic edit that should preserve the original composition exactly
- A simple color change, crop, rotate, resize, or annotation
- A request for true masked inpainting or outpainting, unless a dedicated inpaint backend is available

In those cases, prefer `edit_image`.
