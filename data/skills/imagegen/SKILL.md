---
name: imagegen
description: Generate new images, broad image variants, or instruction-based image edits with the local SD3.5-Large-Turbo backend (sd.cpp, CPU). Use for creative generation and semantic image edits; use deterministic image tools for exact crops, annotations, format changes, or precise compositing.
---

# Skill: imagegen

Use this skill when the user asks for a generated image, a style or content variant of an existing image, or a natural-language semantic edit.

Do not use this skill for exact pixel operations: crop, resize, rotate, annotate, deterministic recolor, cleanup, format conversion, or precise compositing. Use `edit_image` for those.

## Backend

SD3.5-Large-Turbo running via `stable-diffusion.cpp` on CPU (~90s at 512², ~170-200s at 768²). No GPU used for image gen. Every command prints JSON with an `output_path`; call `attach_image` with that path so the result appears in chat.

**After attaching:** do not attempt to describe, evaluate, or comment on whether you can see the image. Just confirm it was generated and attached. The user evaluates the result visually.

## Commands

The script is `$CLARA_APP_ROOT/scripts/imagegen.py`, run with plain `python3` (no special venv needed).

### txt2img — generate a new image from text

```bash
python3 "$CLARA_APP_ROOT/scripts/imagegen.py" txt2img --prompt "<specific visual description>"
```

Use concrete visual nouns, composition, lighting, medium, and mood.

### img2img — broad variant from an existing image

```bash
python3 "$CLARA_APP_ROOT/scripts/imagegen.py" img2img \
  --prompt "<new style or description>" \
  --init-image "/path/to/image.png" \
  --strength 0.6
```

`--strength` controls how much the source drifts (0.3 = preserve more, 0.8 = allow more change). Use the uploaded image's `local_path` from chat context as `--init-image`.

### edit — instruction-based semantic editing

```bash
python3 "$CLARA_APP_ROOT/scripts/imagegen.py" edit \
  --prompt "<instruction>" \
  --init-image "/path/to/image.png"
```

Use `edit` for semantic changes like "replace the sofa with a green velvet one" or "make the wall blue". The backend is SD3.5 img2img at strength 0.6 — good for restyle and recolor, softer for surgical object moves. Check the result and iterate.

## Recommended Defaults

`txt2img`: `--steps 4 --guidance 1.0 --width 768 --height 768`

`img2img`: `--steps 4 --guidance 1.0 --strength 0.6`

`edit`: `--steps 4 --guidance 1.0` (strength fixed at 0.6 internally)

## When To Use Each Mode

| Request                                    | Command                      |
| ------------------------------------------ | ---------------------------- |
| "Generate an image of a mountain"          | `txt2img`                    |
| "Make this photo look like a painting"     | `img2img`                    |
| "Replace the sofa with a green velvet one" | `edit`                       |
| "Add a curtain to the window"              | `edit`                       |
| "Change the wall color to blue"            | `edit`                       |
| Crop, resize, annotate, recolor (precise)  | `edit_image` (built-in tool) |
