"""Wan Remix native ComfyUI graph and request contract (no prompt rewriting)."""

import base64
import hashlib
import math
from pathlib import Path

MODEL = "wan-remix"
HIGH = "wan_remix_i2v_v3_high_fp8.safetensors"
LOW = "wan_remix_i2v_v3_low_fp8.safetensors"
ENCODER = "wan_remix_umt5_bf16_comfy.safetensors"
VAE = "wan_remix.safetensors"
ROOT = Path.home() / "clara-media-cuda/wan"
NUMBERS = {
    "fps": (1, 240, False),
    "frames": (1, 16384, True),
    "switch_step": (1, 9999, True),
    "guidance_high": (0, 100, False),
    "guidance_low": (0, 100, False),
    "shift_high": (0, 100, False),
    "shift_low": (0, 100, False),
    "tile_size": (64, 4096, True),
    "tile_overlap": (0, 4096, True),
    "temporal_size": (8, 4096, True),
    "temporal_overlap": (4, 4096, True),
}
STRINGS = ("sampler_high", "sampler_low", "scheduler_high", "scheduler_low")
CONTROLS = {*NUMBERS, *STRINGS, "tiled_vae", "start_frame", "end_frame"}


def validate(settings, common_allowed, common_validator):
    if set(settings) - (common_allowed | CONTROLS | {"model", "provenance"}):
        raise ValueError("Unknown generation option")
    unsupported = {
        "reference",
        "reference_images",
        "reference_videos",
        "reference_audios",
        "include_reference_video_audio",
        "reference_image_size",
        "profile",
    }
    if unsupported & set(settings):
        raise ValueError("WAN uses start_frame/end_frame, not MiniMax reference-media options")
    if settings.get("include_audio", False) is not False:
        raise ValueError("WAN Remix has no audio output; use include_audio=false")
    for key, (low, high, integer) in NUMBERS.items():
        if key not in settings:
            continue
        value = settings[key]
        if (
            type(value) not in (int, float)
            or not math.isfinite(value)
            or not low <= value <= high
            or (integer and type(value) is not int)
        ):
            raise ValueError(f"Invalid {key}")
    for key in STRINGS:
        if key in settings and (not isinstance(settings[key], str) or not settings[key].strip()):
            raise ValueError(f"Invalid {key}")
    if type(settings.get("tiled_vae", True)) is not bool:
        raise ValueError("tiled_vae must be a boolean")
    if settings.get("steps", 0) < 2 or not 0 < settings.get(
        "switch_step", settings.get("steps", 0) // 2
    ) < settings.get("steps", 0):
        raise ValueError("WAN requires steps >= 2 and 0 < switch_step < steps")
    frames = settings.get("frames")
    fps = settings.get("fps", 16)
    duration = settings.get("duration_seconds")
    if frames is None:
        if type(duration) not in (float, int) or not math.isfinite(duration) or duration <= 0:
            raise ValueError("WAN requires frames or a positive duration_seconds")
        # Native temporal grid. Duration requests round to the nearest 4k+1 frame count.
        frames = max(1, math.floor((duration * fps - 1) / 4 + 0.5) * 4 + 1)
    if frames % 4 != 1 or not 1 <= frames <= 16384:
        raise ValueError("WAN frames must be 4k+1, from 1 to 16381")
    if settings.get("tile_overlap", 64) >= settings.get("tile_size", 256):
        raise ValueError("tile_overlap must be smaller than tile_size")
    if settings.get("temporal_overlap", 8) >= settings.get("temporal_size", 32):
        raise ValueError("temporal_overlap must be smaller than temporal_size")
    for key in ("width", "height"):
        value = settings.get(key)
        if type(value) is not int or not 16 <= value <= 16384 or value % 16:
            raise ValueError(f"WAN {key} must be a multiple of 16 from 16 to 16384")
    # Reuse exact common transport, prompt and image-byte validation without H3's timing rules.
    surrogate = {key: value for key, value in settings.items() if key in common_allowed}
    surrogate.update(
        duration_seconds=1,
        include_audio=False,
        width=math.ceil(settings["width"] / 32) * 32,
        height=math.ceil(settings["height"] / 32) * 32,
    )
    refs = [settings["start_frame"]] if settings.get("start_frame") else []
    if not refs:
        raise ValueError(
            "WAN requires start_frame; use generate-clara-video to generate one with Krea"
        )
    if settings.get("end_frame") is not None:
        refs.append(settings["end_frame"])
    surrogate["reference_images"] = refs
    common_validator(surrogate)
    return {
        **settings,
        "frames": frames,
        "fps": fps,
        "duration_seconds": frames / fps,
        "include_audio": False,
    }


def prepare(settings, prefix, out, root=ROOT):
    names, metadata = {}, []
    for key in ("start_frame", "end_frame"):
        if key not in settings:
            continue
        reference = settings[key]
        data = base64.b64decode(reference["base64"], validate=True)
        suffix = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}[
            reference["mime"]
        ]
        name = prefix + "-" + key + suffix
        (root / "input" / name).write_bytes(data)
        (out / (key + suffix)).write_bytes(data)
        names[key] = name
        metadata.append(
            {"type": key, "mime": reference["mime"], "sha256": hashlib.sha256(data).hexdigest()}
        )
    return names, metadata


def workflow(settings, prefix, media):
    graph = {}

    def node(key, kind, **inputs):
        graph[str(key)] = {"class_type": kind, "inputs": inputs}

    node(1, "UNETLoader", unet_name=HIGH, weight_dtype="fp8_e4m3fn")
    node(2, "CLIPLoader", clip_name=ENCODER, type="wan", device="default")
    node(3, "VAELoader", vae_name=VAE)
    node(4, "CLIPTextEncode", clip=["2", 0], text=settings["prompt"])
    node(5, "CLIPTextEncode", clip=["2", 0], text=settings.get("negative_prompt", ""))
    node(31, "LoadImage", image=media["start_frame"])
    inputs = {
        "positive": ["4", 0],
        "negative": ["5", 0],
        "vae": ["3", 0],
        "start_image": ["31", 0],
        "width": settings["width"],
        "height": settings["height"],
        "length": settings["frames"],
        "batch_size": 1,
    }
    if "end_frame" in media:
        node(32, "LoadImage", image=media["end_frame"])
        inputs["end_image"] = ["32", 0]
    node(6, "WanFirstLastFrameToVideo" if "end_frame" in media else "WanImageToVideo", **inputs)
    node(12, "UNETLoader", unet_name=LOW, weight_dtype="fp8_e4m3fn")
    for key, source, stage in ((10, 1, "high"), (20, 12, "low")):
        node(
            key, "ModelSamplingSD3", model=[str(source), 0], shift=settings.get("shift_" + stage, 8)
        )
    node(26, "ClipProjFree", scope="all models", after=["6", 0])
    split = settings.get("switch_step", settings["steps"] // 2)
    for key, model, stage, latent, start, end, noise, leftover in (
        (7, 10, "high", ["6", 2], 0, split, "enable", "enable"),
        (17, 20, "low", ["27", 0], split, settings["steps"], "disable", "disable"),
    ):
        node(
            key,
            "KSamplerAdvanced",
            model=[str(model), 0],
            positive=["26", 0],
            negative=["6", 1],
            latent_image=latent,
            add_noise=noise,
            noise_seed=settings["seed"],
            steps=settings["steps"],
            cfg=settings.get("guidance_" + stage, settings.get("guidance", 1)),
            sampler_name=settings.get("sampler_" + stage, settings.get("sampler", "euler")),
            scheduler=settings.get("scheduler_" + stage, settings.get("scheduler", "simple")),
            start_at_step=start,
            end_at_step=end,
            return_with_leftover_noise=leftover,
        )
    node(27, "ClipProjFree", scope="all models", after=["7", 0])
    node(28, "ClipProjFree", scope="all models", after=["17", 0])
    decode = {"samples": ["28", 0], "vae": ["3", 0]}
    if settings.get("tiled_vae", True):
        decode.update(
            tile_size=settings.get("tile_size", 256),
            overlap=settings.get("tile_overlap", 64),
            temporal_size=settings.get("temporal_size", 32),
            temporal_overlap=settings.get("temporal_overlap", 8),
        )
    node(8, "VAEDecodeTiled" if settings.get("tiled_vae", True) else "VAEDecode", **decode)
    node(11, "SaveImage", images=["8", 0], filename_prefix=f"{prefix}/frames/frame")
    return graph, settings["frames"], settings["frames"]
