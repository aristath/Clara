"""Verify the studio's exact WAN bundle and provision an RTX-only runtime."""

import hashlib
import json
from pathlib import Path

WEIGHTS = {
    "diffusion_models/wan_remix_i2v_v3_high_fp8.safetensors": (
        14291272136,
        "2ac60c97ca6911090cdbdf055b685af3646b7bd93c19c9aae0f86f4ea018e97d",
    ),
    "diffusion_models/wan_remix_i2v_v3_low_fp8.safetensors": (
        14291272136,
        "a239063c377e530229c4e5b1fecdcbe9de1201a30126dd42297435287e713229",
    ),
    "text_encoders/wan_remix_umt5_bf16_comfy.safetensors": (
        11366399657,
        "0fc38a37e6cece8269c0c42440820c1fb6d5c220d22538fd0a9224a1cec697a4",
    ),
    "vae/wan_remix.safetensors": (
        253815318,
        "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b",
    ),
}


def main():
    home = Path.home()
    bundle, root = home / "models/wan-remix", home / "clara-media-cuda/wan"
    target = json.loads((home / "clara-media-cuda/krea/runtime.json").read_text())
    weights = {}
    for relative, (size, expected) in WEIGHTS.items():
        source = bundle / relative
        info = source.stat()
        with source.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if info.st_size != size or digest != expected:
            raise RuntimeError(f"WAN weight verification failed: {relative}")
        weights[relative] = {"size": size, "mtime_ns": info.st_mtime_ns, "sha256": digest}
    for name in ("input", "output", "temp", "user", "models", "custom_nodes"):
        (root / name).mkdir(parents=True, exist_ok=True)
    links = {
        root / "models" / name: bundle / name
        for name in ("diffusion_models", "text_encoders", "vae")
    }
    links[root / "custom_nodes/ComfyUI-ClipProj"] = (
        home / "models/krea2/runtime-support/custom_nodes/ComfyUI-ClipProj"
    )
    for destination, source in links.items():
        if destination.is_symlink() and destination.resolve() == source.resolve():
            continue
        if destination.exists() or destination.is_symlink():
            raise RuntimeError(f"Refusing to replace existing path: {destination}")
        destination.symlink_to(source, target_is_directory=True)
    runtime = {
        "pipeline": "wan-remix-cuda",
        "backend": "CUDA ComfyUI",
        "gpu_uuid": target["gpu_uuid"],
        "weights": weights,
    }
    (root / "runtime.json").write_text(json.dumps(runtime, indent=2) + "\n")
    print(f"Verified {len(weights)} WAN weights and provisioned {root}; no services restarted.")


if __name__ == "__main__":
    main()
