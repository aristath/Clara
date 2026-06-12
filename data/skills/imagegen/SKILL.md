---
name: imagegen
description: Generate new images, broad image variants, or instruction-based image edits with the local SD Turbo / InstructPix2Pix backend. Use for creative generation and semantic image edits; use deterministic image tools for exact crops, annotations, format changes, or precise compositing.
---

# Skill: imagegen

Use this skill when the user asks for a generated image, a style or content variant of an existing image, or a natural-language semantic edit.

Do not use this skill for exact pixel operations: crop, resize, rotate, annotate, deterministic recolor, cleanup, format conversion, or precise compositing. Use `edit_image` for those.

## Commands

The backend lives at `$CLARA_APP_ROOT/scripts/imagegen.py` and runs through `$CLARA_APP_ROOT/.venv-openjourney/bin/python`. Every command prints JSON with an `output_path`; call `attach_image` with that path so the result appears in chat.

### txt2img - generate a new image from text

```bash
"$CLARA_APP_ROOT/.venv-openjourney/bin/python" "$CLARA_APP_ROOT/scripts/imagegen.py" txt2img --prompt "<specific visual description>"
```

Use concrete visual nouns, composition, lighting, medium, and mood. Avoid vague prompt-only goals such as "make it better".

### img2img - broad variant from an existing image

```bash
"$CLARA_APP_ROOT/.venv-openjourney/bin/python" "$CLARA_APP_ROOT/scripts/imagegen.py" img2img --prompt "<new style or description>" --init-image "/path/to/image.png" --strength 0.5
```

Use `img2img` when the source image can drift toward new content or style. Use the uploaded image's `local_path` from chat context as `--init-image`.

### edit - instruction-based semantic editing

```bash
"$CLARA_APP_ROOT/.venv-openjourney/bin/python" "$CLARA_APP_ROOT/scripts/imagegen.py" edit --prompt "<instruction>" --init-image "/path/to/image.png"
```

Use `edit` for semantic changes like "remove the couch pillows", "add a green curtain", or "make the wall blue". It is not masked inpainting; check the result and iterate if the composition changes too much.

## Recommended Defaults

`txt2img`: `--steps 2 --guidance 0.0 --width 512 --height 512`

`img2img`: `--steps 2 --guidance 0.0 --strength 0.5`

`edit`: `--steps 10 --guidance 7.5 --image-guidance 1.5`

Higher `--image-guidance` (1.5 to 2.5) preserves the source more closely. Lower values (1.0 to 1.5) allow a more aggressive edit.

## When To Use Each Mode

| Request                                   | Command                      |
| ----------------------------------------- | ---------------------------- |
| "Generate an image of a mountain"         | `txt2img`                    |
| "Make this photo look like a painting"    | `img2img`                    |
| "Remove the couch pillows"                | `edit`                       |
| "Add a green curtain to the window"       | `edit`                       |
| "Change the wall color to blue"           | `edit`                       |
| Crop, resize, annotate, recolor (precise) | `edit_image` (built-in tool) |
