#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Optional

import torch
from PIL import Image

logging.getLogger("transformers").setLevel(logging.ERROR)
logging.getLogger("diffusers").setLevel(logging.ERROR)

from diffusers import DPMSolverMultistepScheduler, StableDiffusionImg2ImgPipeline, StableDiffusionPipeline

MODEL_ID = os.environ.get("OPENJOURNEY_MODEL_ID", "prompthero/openjourney")
DEFAULT_OUTPUT_DIR = Path(os.environ.get("OPENJOURNEY_OUTPUT_DIR", str(Path.home() / ".assistant" / "generated-images")))
DEFAULT_WIDTH = int(os.environ.get("OPENJOURNEY_WIDTH", "512"))
DEFAULT_HEIGHT = int(os.environ.get("OPENJOURNEY_HEIGHT", "512"))
DEFAULT_STEPS = int(os.environ.get("OPENJOURNEY_STEPS", "25"))
DEFAULT_GUIDANCE = float(os.environ.get("OPENJOURNEY_GUIDANCE", "7.5"))
DEFAULT_STRENGTH = float(os.environ.get("OPENJOURNEY_STRENGTH", "0.65"))


def clamp_dimension(value: int) -> int:
    return max(64, (value // 8) * 8)


def slugify(value: str, limit: int = 48) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    return slug[:limit] or "openjourney"


def default_output_path(kind: str, prompt: str, output: Optional[str]) -> Path:
    if output:
        return Path(output).expanduser()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return DEFAULT_OUTPUT_DIR / f"{stamp}-{kind}-{slugify(prompt)}.png"


def configure_torch() -> None:
    threads = int(os.environ.get("OPENJOURNEY_THREADS", str(os.cpu_count() or 4)))
    torch.set_num_threads(max(1, threads))
    torch.set_num_interop_threads(1)


@dataclass
class PipelineSet:
    txt2img: StableDiffusionPipeline
    img2img: StableDiffusionImg2ImgPipeline


@lru_cache(maxsize=1)
def load_pipelines() -> PipelineSet:
    configure_torch()

    common_kwargs = {
        "torch_dtype": torch.float32,
        "low_cpu_mem_usage": True,
        "safety_checker": None,
        "requires_safety_checker": False,
    }

    txt2img = StableDiffusionPipeline.from_pretrained(MODEL_ID, **common_kwargs)
    img2img = StableDiffusionImg2ImgPipeline.from_pretrained(MODEL_ID, **common_kwargs)

    txt2img.scheduler = DPMSolverMultistepScheduler.from_config(txt2img.scheduler.config)
    img2img.scheduler = DPMSolverMultistepScheduler.from_config(img2img.scheduler.config)

    for pipe in (txt2img, img2img):
        pipe.to("cpu")
        pipe.enable_attention_slicing()
        pipe.vae.enable_slicing()

    return PipelineSet(txt2img=txt2img, img2img=img2img)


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
    pipelines = load_pipelines()
    path = default_output_path("txt2img", prompt, output)
    generator = torch.Generator(device="cpu")
    if seed is not None:
        generator = generator.manual_seed(seed)
    result = pipelines.txt2img(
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
    pipelines = load_pipelines()
    source = Image.open(init_image).convert("RGB")
    path = default_output_path("img2img", prompt, output)
    generator = torch.Generator(device="cpu")
    if seed is not None:
        generator = generator.manual_seed(seed)
    result = pipelines.img2img(
        prompt=prompt,
        image=source,
        negative_prompt=negative_prompt or None,
        num_inference_steps=steps,
        guidance_scale=guidance,
        strength=strength,
        generator=generator,
    )
    save_image(result.images[0], path)
    return path


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="OpenJourney Stable Diffusion helper")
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

    img = sub.add_parser("img2img", help="Rework an existing image from text")
    img.add_argument("--prompt", required=True)
    img.add_argument("--init-image", required=True)
    img.add_argument("--output")
    img.add_argument("--negative-prompt")
    img.add_argument("--steps", type=int, default=DEFAULT_STEPS)
    img.add_argument("--guidance", type=float, default=DEFAULT_GUIDANCE)
    img.add_argument("--strength", type=float, default=DEFAULT_STRENGTH)
    img.add_argument("--seed", type=int)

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
        else:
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
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(json.dumps({
        "model": MODEL_ID,
        "command": args.command,
        "output_path": str(output),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
