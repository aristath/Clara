#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

SDCPP_BINARY = os.environ.get(
    "SDCPP_BINARY",
    "/var/home/aristath/stable-diffusion.cpp/build/bin/sd-cli",
)
SDCPP_MODEL = os.environ.get(
    "SDCPP_MODEL",
    "/var/home/aristath/models/sd35/sd3.5_large_turbo-FULL.safetensors",
)
SDCPP_CLIP_L = os.environ.get(
    "SDCPP_CLIP_L",
    "/var/home/aristath/models/sd35/clip_l.safetensors",
)
SDCPP_CLIP_G = os.environ.get(
    "SDCPP_CLIP_G",
    "/var/home/aristath/models/sd35/clip_g.safetensors",
)
SDCPP_T5XXL = os.environ.get(
    "SDCPP_T5XXL",
    "/var/home/aristath/models/sd35/t5xxl-Q5_K_M.gguf",
)

_default_output_dir = str(Path.home() / ".clara" / "generated-images")
DEFAULT_OUTPUT_DIR = Path(os.environ.get("IMAGEGEN_OUTPUT_DIR", _default_output_dir))
DEFAULT_WIDTH = int(os.environ.get("IMAGEGEN_WIDTH", "768"))
DEFAULT_HEIGHT = int(os.environ.get("IMAGEGEN_HEIGHT", "768"))
DEFAULT_STEPS = int(os.environ.get("IMAGEGEN_STEPS", "4"))
DEFAULT_GUIDANCE = float(os.environ.get("IMAGEGEN_GUIDANCE", "1.0"))
DEFAULT_STRENGTH = float(os.environ.get("IMAGEGEN_STRENGTH", "0.6"))
DEFAULT_EDIT_STEPS = int(os.environ.get("IMAGEGEN_EDIT_STEPS", "4"))

MODEL_NAME = "sd3.5-large-turbo"


def clamp_dimension(value: int) -> int:
    return max(64, (value // 64) * 64)


def bounded_strength(value: str) -> float:
    strength = float(value)
    if strength <= 0.0 or strength > 1.0:
        raise argparse.ArgumentTypeError("--strength must be > 0 and <= 1")
    return strength


def slugify(value: str, limit: int = 48) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    return slug[:limit] or "imagegen"


def default_output_path(kind: str, prompt: str, output: str | None) -> Path:
    if output:
        return Path(output).expanduser()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return DEFAULT_OUTPUT_DIR / f"{stamp}-{kind}-{slugify(prompt)}.png"


def run_sdcli(cmd: list[str]) -> None:
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"sd-cli exited with code {result.returncode}")


def base_cmd(output: Path) -> list[str]:
    output.parent.mkdir(parents=True, exist_ok=True)
    return [
        SDCPP_BINARY,
        "-M",
        "img_gen",
        "-m",
        SDCPP_MODEL,
        "--clip_l",
        SDCPP_CLIP_L,
        "--clip_g",
        SDCPP_CLIP_G,
        "--t5xxl",
        SDCPP_T5XXL,
        "--type",
        "q8_0",
        "--backend",
        "cpu",
        "-o",
        str(output),
    ]


def run_txt2img(
    prompt: str,
    output: str | None,
    negative_prompt: str | None,
    width: int,
    height: int,
    steps: int,
    guidance: float,
    seed: int | None,
) -> Path:
    path = default_output_path("txt2img", prompt, output)
    cmd = [
        *base_cmd(path),
        "-p",
        prompt,
        "--steps",
        str(steps),
        "--cfg-scale",
        str(guidance),
        "-W",
        str(clamp_dimension(width)),
        "-H",
        str(clamp_dimension(height)),
    ]
    if negative_prompt:
        cmd += ["-n", negative_prompt]
    if seed is not None:
        cmd += ["-s", str(seed)]
    run_sdcli(cmd)
    return path


def run_img2img(
    prompt: str,
    init_image: str,
    output: str | None,
    negative_prompt: str | None,
    steps: int,
    guidance: float,
    strength: float,
    seed: int | None,
) -> Path:
    path = default_output_path("img2img", prompt, output)
    cmd = [
        *base_cmd(path),
        "-i",
        init_image,
        "--strength",
        str(strength),
        "-p",
        prompt,
        "--steps",
        str(steps),
        "--cfg-scale",
        str(guidance),
    ]
    if negative_prompt:
        cmd += ["-n", negative_prompt]
    if seed is not None:
        cmd += ["-s", str(seed)]
    run_sdcli(cmd)
    return path


def run_edit(
    prompt: str,
    init_image: str,
    output: str | None,
    steps: int,
    guidance: float,
    strength: float,
    width: int | None,
    height: int | None,
    seed: int | None,
) -> Path:
    # SD3.5 img2img at strength 0.6 is the substitute for instruct-pix2pix.
    # sd.cpp downscales the init image to -W/-H, so callers pass a capped size
    # to keep large photos tractable on CPU.
    path = default_output_path("edit", prompt, output)
    cmd = [
        *base_cmd(path),
        "-i",
        init_image,
        "--strength",
        str(strength),
        "-p",
        prompt,
        "--steps",
        str(steps),
        "--cfg-scale",
        str(guidance),
    ]
    if width is not None:
        cmd += ["-W", str(clamp_dimension(width))]
    if height is not None:
        cmd += ["-H", str(clamp_dimension(height))]
    if seed is not None:
        cmd += ["-s", str(seed)]
    run_sdcli(cmd)
    return path


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Image generation via SD3.5-Large-Turbo (sd.cpp)")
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

    img = sub.add_parser("img2img", help="Restyle or broadly edit an existing image")
    img.add_argument("--prompt", required=True)
    img.add_argument("--init-image", required=True)
    img.add_argument("--output")
    img.add_argument("--negative-prompt")
    img.add_argument("--steps", type=int, default=DEFAULT_STEPS)
    img.add_argument("--guidance", type=float, default=DEFAULT_GUIDANCE)
    img.add_argument("--strength", type=bounded_strength, default=DEFAULT_STRENGTH)
    img.add_argument("--seed", type=int)

    edit = sub.add_parser("edit", help="Edit an image using a natural-language instruction")
    edit.add_argument("--prompt", required=True, help="Edit instruction")
    edit.add_argument("--init-image", required=True)
    edit.add_argument("--output")
    edit.add_argument("--steps", type=int, default=DEFAULT_EDIT_STEPS)
    edit.add_argument("--guidance", type=float, default=DEFAULT_GUIDANCE)
    edit.add_argument("--strength", type=bounded_strength, default=DEFAULT_STRENGTH)
    edit.add_argument("--width", type=int, help="Output width; init image is downscaled to this")
    edit.add_argument("--height", type=int, help="Output height; init image is downscaled to this")
    # accepted for CLI compat; not used by SD3.5 img2img backend
    edit.add_argument("--image-guidance", type=float, default=1.5)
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
                args.strength,
                args.width,
                args.height,
                args.seed,
            )
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    print(
        json.dumps(
            {
                "model": MODEL_NAME,
                "command": args.command,
                "output_path": str(output),
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
