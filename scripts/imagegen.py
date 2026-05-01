#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Optional

import torch
from PIL import Image

logging.getLogger("transformers").setLevel(logging.ERROR)
logging.getLogger("diffusers").setLevel(logging.ERROR)

from diffusers import AutoPipelineForImage2Image, AutoPipelineForText2Image, StableDiffusionInstructPix2PixPipeline

MODEL_ID = os.environ.get("IMAGEGEN_MODEL_ID", "stabilityai/sd-turbo")
EDIT_MODEL_ID = os.environ.get("IMAGEGEN_EDIT_MODEL_ID", "timbrooks/instruct-pix2pix")
DEFAULT_OUTPUT_DIR = Path(os.environ.get("IMAGEGEN_OUTPUT_DIR", str(Path.home() / ".assistant" / "generated-images")))
DEFAULT_WIDTH = int(os.environ.get("IMAGEGEN_WIDTH", "512"))
DEFAULT_HEIGHT = int(os.environ.get("IMAGEGEN_HEIGHT", "512"))
# sd-turbo works best at 1-4 steps with guidance_scale=0
DEFAULT_STEPS = int(os.environ.get("IMAGEGEN_STEPS", "2"))
DEFAULT_GUIDANCE = float(os.environ.get("IMAGEGEN_GUIDANCE", "0.0"))
DEFAULT_STRENGTH = float(os.environ.get("IMAGEGEN_STRENGTH", "0.5"))
# instruct-pix2pix guidance scales
DEFAULT_EDIT_GUIDANCE = float(os.environ.get("IMAGEGEN_EDIT_GUIDANCE", "7.5"))
DEFAULT_IMAGE_GUIDANCE = float(os.environ.get("IMAGEGEN_IMAGE_GUIDANCE", "1.5"))
DEFAULT_EDIT_STEPS = int(os.environ.get("IMAGEGEN_EDIT_STEPS", "10"))


def clamp_dimension(value: int) -> int:
    return max(64, (value // 8) * 8)


def bounded_strength(value: str) -> float:
    strength = float(value)
    if strength <= 0.0 or strength > 1.0:
        raise argparse.ArgumentTypeError("--strength must be > 0 and <= 1")
    return strength


def slugify(value: str, limit: int = 48) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    return slug[:limit] or "imagegen"


def default_output_path(kind: str, prompt: str, output: Optional[str]) -> Path:
    if output:
        return Path(output).expanduser()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return DEFAULT_OUTPUT_DIR / f"{stamp}-{kind}-{slugify(prompt)}.png"


def configure_torch() -> None:
    threads = int(os.environ.get("IMAGEGEN_THREADS", str(os.cpu_count() or 4)))
    torch.set_num_threads(max(1, threads))
    torch.set_num_interop_threads(1)


@lru_cache(maxsize=1)
def load_txt2img():
    configure_torch()
    pipe = AutoPipelineForText2Image.from_pretrained(
        MODEL_ID,
        torch_dtype=torch.float32,
        low_cpu_mem_usage=True,
    )
    pipe.set_progress_bar_config(disable=True)
    pipe.to("cpu")
    return pipe


@lru_cache(maxsize=1)
def load_img2img():
    configure_torch()
    pipe = AutoPipelineForImage2Image.from_pretrained(
        MODEL_ID,
        torch_dtype=torch.float32,
        low_cpu_mem_usage=True,
    )
    pipe.set_progress_bar_config(disable=True)
    pipe.to("cpu")
    return pipe


@lru_cache(maxsize=1)
def load_edit():
    configure_torch()
    pipe = StableDiffusionInstructPix2PixPipeline.from_pretrained(
        EDIT_MODEL_ID,
        torch_dtype=torch.float32,
        low_cpu_mem_usage=True,
        safety_checker=None,
    )
    pipe.set_progress_bar_config(disable=True)
    pipe.to("cpu")
    return pipe


def save_image(image: Image.Image, output: Path) -> Path:
    output.parent.mkdir(parents=True, exist_ok=True)
    image.save(output)
    return output


def run_txt2img(
    prompt: str,
    output: Optional[str],
    negative_prompt: Optional[str],
    width: int,
    height: int,
    steps: int,
    guidance: float,
    seed: Optional[int],
) -> Path:
    pipe = load_txt2img()
    path = default_output_path("txt2img", prompt, output)
    generator = torch.Generator(device="cpu")
    if seed is not None:
        generator = generator.manual_seed(seed)
    result = pipe(
        prompt=prompt,
        negative_prompt=negative_prompt or None,
        num_inference_steps=steps,
        guidance_scale=guidance,
        width=clamp_dimension(width),
        height=clamp_dimension(height),
        generator=generator,
    )
    save_image(result.images[0], path)
    return path


def run_img2img(
    prompt: str,
    init_image: str,
    output: Optional[str],
    negative_prompt: Optional[str],
    steps: int,
    guidance: float,
    strength: float,
    seed: Optional[int],
) -> Path:
    pipe = load_img2img()
    source = Image.open(init_image).convert("RGB")
    path = default_output_path("img2img", prompt, output)
    generator = torch.Generator(device="cpu")
    if seed is not None:
        generator = generator.manual_seed(seed)
    # Ensure num_inference_steps * strength >= 1 (sd-turbo requirement)
    effective_steps = max(steps, int(1.0 / strength) + 1)
    result = pipe(
        prompt=prompt,
        image=source,
        negative_prompt=negative_prompt or None,
        num_inference_steps=effective_steps,
        guidance_scale=guidance,
        strength=strength,
        generator=generator,
    )
    save_image(result.images[0], path)
    return path


def run_edit(
    prompt: str,
    init_image: str,
    output: Optional[str],
    steps: int,
    guidance: float,
    image_guidance: float,
    seed: Optional[int],
) -> Path:
    pipe = load_edit()
    source = Image.open(init_image).convert("RGB")
    # instruct-pix2pix works best at the model's native resolution (512x512)
    source = source.resize((512, 512))
    path = default_output_path("edit", prompt, output)
    generator = torch.Generator(device="cpu")
    if seed is not None:
        generator = generator.manual_seed(seed)
    result = pipe(
        prompt=prompt,
        image=source,
        num_inference_steps=steps,
        guidance_scale=guidance,
        image_guidance_scale=image_guidance,
        generator=generator,
    )
    save_image(result.images[0], path)
    return path


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Image generation helper (sd-turbo / generic)")
    sub = parser.add_subparsers(dest="command", required=True)

    txt = sub.add_parser("txt2img", help="Generate an image from text")
    txt.add_argument("--prompt", required=True)
    txt.add_argument("--output")
    txt.add_argument("--negative-prompt")
    txt.add_argument("--width", type=int, default=DEFAULT_WIDTH)
    txt.add_argument("--height", type=int, default=DEFAULT_HEIGHT)
    txt.add_argument("--steps", type=int, default=DEFAULT_STEPS)
    txt.add_argument("--guidance", type=float, default=DEFAULT_GUIDANCE)
    txt.add_argument("--seed", type=int)

    img = sub.add_parser("img2img", help="Edit an existing image from text")
    img.add_argument("--prompt", required=True)
    img.add_argument("--init-image", required=True)
    img.add_argument("--output")
    img.add_argument("--negative-prompt")
    img.add_argument("--steps", type=int, default=DEFAULT_STEPS)
    img.add_argument("--guidance", type=float, default=DEFAULT_GUIDANCE)
    img.add_argument("--strength", type=bounded_strength, default=DEFAULT_STRENGTH)
    img.add_argument("--seed", type=int)

    edit = sub.add_parser("edit", help="Edit an image using a natural-language instruction")
    edit.add_argument("--prompt", required=True, help="Edit instruction, e.g. 'remove the couch pillows'")
    edit.add_argument("--init-image", required=True)
    edit.add_argument("--output")
    edit.add_argument("--steps", type=int, default=DEFAULT_EDIT_STEPS)
    edit.add_argument("--guidance", type=float, default=DEFAULT_EDIT_GUIDANCE)
    edit.add_argument("--image-guidance", type=float, default=DEFAULT_IMAGE_GUIDANCE)
    edit.add_argument("--seed", type=int)

    return parser


def main() -> int:
    args = build_parser().parse_args()

    try:
        if args.command == "txt2img":
            output = run_txt2img(
                args.prompt,
                args.output,
                args.negative_prompt,
                args.width,
                args.height,
                args.steps,
                args.guidance,
                args.seed,
            )
        elif args.command == "img2img":
            output = run_img2img(
                args.prompt,
                args.init_image,
                args.output,
                args.negative_prompt,
                args.steps,
                args.guidance,
                args.strength,
                args.seed,
            )
        else:
            output = run_edit(
                args.prompt,
                args.init_image,
                args.output,
                args.steps,
                args.guidance,
                args.image_guidance,
                args.seed,
            )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(json.dumps({
        "model": EDIT_MODEL_ID if args.command == "edit" else MODEL_ID,
        "command": args.command,
        "output_path": str(output),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
